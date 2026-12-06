import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {WebSocketServer} from 'ws';
import {CodexClient, deliverToThread} from '../src/codex.js';

test('lists live sessions that have not yet been saved to thread history', async () => {
  const client = new CodexClient('/unused');
  const calls = [];
  client.request = async (method, params) => {
    calls.push({method, params});
    if (method === 'thread/list' && !params.cursor) {
      return {data: [{id: 'saved', cwd: '/repo/old', updatedAt: 10, status: {type: 'notLoaded'}}], nextCursor: 'next'};
    }
    if (method === 'thread/list') return {data: [], nextCursor: null};
    if (method === 'thread/loaded/list') return {data: ['front', 'back']};
    if (method === 'thread/read') {
      return {thread: {id: params.threadId, cwd: `/repo/${params.threadId}`, updatedAt: 20, status: {type: 'idle'}}};
    }
    throw new Error(`Unexpected request: ${method}`);
  };

  const threads = await client.listThreads();
  assert.deepEqual(threads.map(thread => thread.id), ['front', 'back', 'saved']);
  assert.equal(threads[0].cwd, '/repo/front');
  assert.equal(threads[1].status.type, 'idle');
  assert.deepEqual(calls.filter(call => call.method === 'thread/read').map(call => call.params.threadId), ['front', 'back']);
});

test('ignores a loaded session that closes while its metadata is being read', async () => {
  const client = new CodexClient('/unused');
  client.request = async method => {
    if (method === 'thread/list') return {data: [], nextCursor: null};
    if (method === 'thread/loaded/list') return {data: ['gone']};
    if (method === 'thread/read') throw new Error('thread not found');
    throw new Error(`Unexpected request: ${method}`);
  };
  assert.deepEqual(await client.listThreads(), []);
});

test('falls back to queue only when Codex confirms steer was not accepted', async t => {
  const directory = await mkdtemp('/tmp/anle-steer-test-');
  t.after(() => rm(directory, {recursive: true, force: true}));
  const socket = join(directory, 'server.sock');
  const log = join(directory, 'queue.log');
  await writeFile(join(directory, 'codex'), `#!/bin/sh\nprintf '%s\\n' "$@" >> "$ANLE_TEST_QUEUE_LOG"\n`, {mode: 0o755});
  const originalPath = process.env.PATH;
  const originalLog = process.env.ANLE_TEST_QUEUE_LOG;
  process.env.PATH = `${directory}:${originalPath}`;
  process.env.ANLE_TEST_QUEUE_LOG = log;
  t.after(() => {
    process.env.PATH = originalPath;
    if (originalLog === undefined) delete process.env.ANLE_TEST_QUEUE_LOG;
    else process.env.ANLE_TEST_QUEUE_LOG = originalLog;
  });

  let mode;
  const rejections = [
    'no active turn to steer',
    'expected active turn id `old-turn` but found `new-turn`',
    'cannot steer a review turn',
  ];
  const http = createServer();
  const server = new WebSocketServer({server: http});
  await new Promise((resolve, reject) => { http.once('error', reject); http.listen(socket, resolve); });
  t.after(() => { for (const ws of server.clients) ws.terminate(); server.close(); http.close(); });
  server.on('connection', ws => ws.on('message', raw => {
    const {id, method} = JSON.parse(raw);
    if (id == null) return;
    const send = (result, error) => ws.send(JSON.stringify({id, result, error}));
    if (method === 'initialize') send({});
    else if (method === 'thread/loaded/list') send({data: ['busy']});
    else if (method === 'thread/turns/list') send({data: [{id: 'old-turn', status: 'inProgress'}]});
    else if (method === 'turn/steer' && mode === 'disconnect') ws.terminate();
    else if (method === 'turn/steer') send(undefined, {code: -32602, message: mode});
    else send(undefined, {code: -32601, message: 'Method not found'});
  }));

  for (const rejection of [...rejections, 'disconnect']) {
    mode = rejection;
    const client = new CodexClient(socket);
    await client.open();
    try {
      if (rejection === 'disconnect') {
        await assert.rejects(deliverToThread('busy', rejection, client), {deliveryState: 'unknown'});
      } else {
        assert.equal(await deliverToThread('busy', rejection, client), 'queued');
      }
    } finally { client.close(); }
  }
  const queued = (await readFile(log, 'utf8')).trimEnd().split('\n');
  assert.equal(queued.filter(arg => arg === 'queue').length, rejections.length);
  assert.equal(queued.filter(arg => arg === `unix://${socket}`).length, rejections.length);
  assert.ok(!queued.includes('disconnect'));
});
