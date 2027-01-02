import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../scripts/airc-bridge.mjs', import.meta.url));
const reset = Math.floor(Date.now() / 1000) + 3600;
const token = 'airc_bridge_' + 'x'.repeat(39) + '-_A0';
const posix = { skip: !process.getuid };
const empty = { sessions: [], windows: [] };

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-probe-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, USERPROFILE: home, PATH: home, AIRC_BRIDGE_TIMEOUT_MS: '2000' };
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
  function tool(name, code) {
    fs.writeFileSync(path.join(home, name), `#!${process.execPath}
      if (Object.keys(process.env).some(key => /^airc_/i.test(key))) process.exit(10);
      console.error('PRIVATE');
      ${code}
    `, { mode: 0o700 });
  }
  function run(flags, input = '', expected = 0) {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [cli, ...flags], {
        cwd: home, env, timeout: 6000, killSignal: 'SIGKILL',
      }, (error, stdout, stderr) => {
        try {
          assert.equal(error ? error.code : 0, expected, stderr || error?.message);
          assert.doesNotMatch(stdout + stderr, /PRIVATE|airc_bridge_x|airc_runner_/);
          resolve(stdout);
        } catch (e) { reject(e); }
      });
      child.stdin.end(input);
    });
  }
  return { home, env, tool, run, print: async () => JSON.parse(await run(['--print'])) };
}

test('only requests rate limits from stdio and reports active Claude agents with opaque ids', posix, async t => {
  const { tool, env, print } = fixture(t);
  env.AIRC_BRIDGE_TOKEN = token;
  env.Airc_OTHER = 'PRIVATE';
  tool('codex', `
    if (process.argv.slice(2).join(' ') !== 'app-server') process.exit(1);
    const methods = ['initialize', 'initialized', 'account/rateLimits/read'];
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { method, id } = JSON.parse(line);
      if (method !== methods.shift()) process.exit(2);
      if (method === 'initialized') return;
      console.log('PRIVATE');
      console.log(JSON.stringify({ method: 'thread/started', params: { title: 'PRIVATE' } }));
      const result = methods.length ? {} : { rateLimits: {
        primary: { usedPercent: 19.5, windowDurationMins: 300, resetsAt: ${reset} },
        secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: ${reset} },
        credits: 'PRIVATE'
      }};
      console.log(JSON.stringify({ id, result }));
    });
  `);
  tool('claude', `
    if (process.argv.slice(2).join(' ') !== 'agents --json') process.exit(1);
    console.log(JSON.stringify([
      { sessionId: 'PRIVATE1', status: 'busy', name: 'PRIVATE', model: 'claude-sonnet-4-6' },
      { id: 'PRIVATE2', state: 'blocked', cwd: 'PRIVATE', model: 'claude-sk-private' },
      { pid: 44, startedAt: 42, status: 'idle', model: '/path/PRIVATE' },
      { id: 'PRIVATE3', state: 'working', status: 'idle' },
      { sessionId: 'PRIVATE4', status: 'waiting', waitingFor: 'PRIVATE' },
      { id: 'PRIVATE5', state: 'done' }, { name: 'PRIVATE' },
      { sessionId: 'PRIVATE6', status: 'PRIVATE' }
    ]));
  `);
  const report = await print();
  assert.deepEqual(report.windows, [
    { provider: 'codex', minutes: 300, remaining: 80.5, resetAt: reset * 1000 },
    { provider: 'codex', minutes: 10080, remaining: 0, resetAt: reset * 1000 },
  ]);
  const ids = report.sessions.map(s => s.id);
  assert.equal(new Set(ids).size, 6);
  for (const id of ids) assert.match(id, /^[\w-]{43}$/);
  assert.deepEqual(report.sessions.map(({ id, ...rest }) => rest), [
    { provider: 'claude', state: 'working', model: 'claude-sonnet-4-6' },
    ...['blocked', 'idle', 'working', 'blocked', 'unknown'].map(state => ({ provider: 'claude', state })),
  ]);
  assert.deepEqual(await print(), report);
});

test('missing, malformed or hung providers do not prevent partial reports', posix, async t => {
  const { tool, env, print } = fixture(t);
  assert.deepEqual(await print(), empty);
  env.AIRC_BRIDGE_TIMEOUT_MS = '500';
  tool('codex', 'setInterval(() => {}, 1000);');
  tool('claude', 'console.log(JSON.stringify([{ sessionId: "test", status: "busy" }]));');
  assert.equal((await print()).sessions[0].state, 'working');
  tool('codex', 'process.exit(1);');
  tool('claude', 'console.log("not JSON");');
  assert.deepEqual(await print(), empty);
  tool('claude', 'setInterval(() => {}, 1000);');
  assert.deepEqual(await print(), empty);
});

test('status line stores only validated numbers privately and expires after five minutes', posix, async t => {
  const { run, print, home } = fixture(t);
  const dir = path.join(home, '.airc-bridge');
  const file = path.join(dir, 'claude.json');
  const save = limits => run(['--claude-statusline'], JSON.stringify({ cwd: 'PRIVATE', rate_limits: limits }));
  const five_hour = { used_percentage: 22.5, resets_at: reset, extra: 'PRIVATE' };
  const seven_day = { used_percentage: 0, resets_at: reset };
  assert.equal(await save({ five_hour, seven_day }), '');
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /PRIVATE/);
  const windows = [
    { provider: 'claude', minutes: 300, remaining: 77.5, resetAt: reset * 1000 },
    { provider: 'claude', minutes: 10080, remaining: 100, resetAt: reset * 1000 },
  ];
  assert.deepEqual(await print(), { sessions: [], windows });
  fs.writeFileSync(file, JSON.stringify([{ ...windows[0], log: 'PRIVATE', provider: 'codex' }]));
  assert.deepEqual((await print()).windows, [windows[0]]);
  fs.chmodSync(file, 0o644);
  assert.deepEqual(await print(), empty);
  await save({ five_hour });
  fs.linkSync(file, path.join(home, 'alias'));
  assert.deepEqual(await print(), empty);
  await save({ five_hour });
  fs.utimesSync(file, new Date(), new Date(Date.now() - 301000));
  assert.deepEqual(await print(), empty);
  await save({ five_hour: { ...five_hour, used_percentage: 101 }, seven_day: { ...seven_day, resets_at: 42 } });
  assert.deepEqual(await print(), empty);
  fs.chmodSync(dir, 0o755);
  await run(['--claude-statusline'], '{}', 1);
  assert.deepEqual(await print(), empty);
});

async function localServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server;
}

test('invalid modes and tokens fail before probing or posting', async t => {
  const { env, home, tool, run } = fixture(t);
  let posts = 0;
  const server = await localServer(t, (req, res) => {
    posts++;
    res.end();
  });
  env.AIRC_URL = `http://127.0.0.1:${server.address().port}/airc`;
  tool('claude', "require('node:fs').writeFileSync('probed', '')");
  env.AIRC_BRIDGE_TOKEN = token;
  assert.doesNotMatch(await run(['--help']), /--execute|runner/);
  await run(['--execute'], '', 2);
  await run(['--print', '--once'], '', 2);
  for (const bad of [token.slice(0, -1), token + 'x', token.slice(0, -1) + '/',
    token.replace('bridge', 'runner'), token + '\n']) {
    env.AIRC_BRIDGE_TOKEN = bad;
    await run(['--once'], '', 1);
  }
  assert.equal(posts, 0);
  assert.ok(!fs.existsSync(path.join(home, 'probed')));
});

test('recurring reports stop immediately on 401 or 403 without reading a response body', async t => {
  const { env, run } = fixture(t);
  const requests = [];
  let status;
  const server = await localServer(t, (req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    res.writeHead(status);
    res.write('PRIVATE'); // Leave the body open until the bridge cancels it.
  });
  env.AIRC_URL = `http://127.0.0.1:${server.address().port}/airc`;
  env.AIRC_BRIDGE_TOKEN = token;
  for (status of [401, 403]) assert.equal(await run([], '', 1), '');
  const expected = ['POST', '/airc/api/bridge/report', 'Bearer ' + token];
  assert.deepEqual(requests, [expected, expected]);
});

test('only posts the sanitized preview to the report route and refuses redirects and unsafe URLs', async t => {
  const { env, print, run, tool } = fixture(t);
  const requests = [];
  const server = await localServer(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push([req.method, req.url, req.headers.authorization, req.headers['content-type'], JSON.parse(body)]);
    if (requests.length === 2) res.writeHead(307, { Location: '/PRIVATE' });
    res.end(JSON.stringify({ command: 'PRIVATE', token }));
  });
  env.AIRC_URL = `http://127.0.0.1:${server.address().port}/airc/`;
  await run(['--once'], '', 1);
  env.AIRC_BRIDGE_TOKEN = token;
  tool('claude', `
    console.log(JSON.stringify([{ sessionId: 'PRIVATE', status: 'busy', prompt: 'PRIVATE', token: '${token}' }]));
  `);
  const report = await print();
  if (process.getuid) assert.deepEqual(report, { windows: [], sessions: [{
    provider: 'claude', state: 'working', id: createHash('sha256').update('claude:PRIVATE').digest('base64url'),
  }] });
  assert.equal(requests.length, 0);
  await run(['--once']);
  await run(['--once'], '', 1);
  const expected = ['POST', '/airc/api/bridge/report', 'Bearer ' + token, 'application/json', report];
  assert.deepEqual(requests, [expected, expected]);
  for (const url of ['http://127.0.0.1.example/airc', 'http://user@localhost/airc',
    'https://localhost/airc?PRIVATE', 'https://localhost/wrong', 'file:///airc']) {
    env.AIRC_URL = url;
    await run(['--once'], '', 1);
  }
});

// Minimal local peer for Node's built-in WebSocket. Only small, masked client frames are needed.
test('shared server reads loaded threads without turns and skips threads unloaded in the meantime', async t => {
  const { env, print } = fixture(t);
  const server = await localServer(t);
  const methods = [];
  let silent = false;
  server.on('upgrade', (req, socket) => {
    assert.equal(req.headers.authorization, undefined);
    t.after(() => socket.destroy());
    // The bridge tears its connection down when a probe times out; in the silent phase
    // that can reset unread frames. Only that ECONNRESET in that phase is expected: any
    // reset during the active phase, or any other socket error, fails the test as an
    // uncaught exception.
    // A reset is a teardown reset only in the silent phase, or once the bridge has closed its
    // side (FIN seen as 'end', or 'close'). A reset on a live socket in the active phase fails.
    let peerClosed = false;
    socket.on('end', () => { peerClosed = true; });
    socket.on('close', () => { peerClosed = true; });
    socket.on('error', error => {
      assert.ok(silent || peerClosed, 'unexpected socket error before the silent timeout phase: ' + error.code);
      assert.equal(error.code, 'ECONNRESET');
    });
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] +
      '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      if (silent) return;
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 6) {
        if ((buffer[0] & 15) === 8) return socket.end(Buffer.from([136, 0]));
        const size = buffer[1] & 127;
        assert.ok(size < 126);
        if (buffer.length < size + 6) return;
        const data = buffer.subarray(6, size + 6).map((byte, i) => byte ^ buffer[2 + i % 4]);
        buffer = buffer.subarray(size + 6);
        const { method, params, id } = JSON.parse(data.toString());
        methods.push(method);
        if (method === 'initialized') continue;
        let result = {};
        if (method === 'thread/loaded/list') {
          result = params.cursor ? { data: ['3', '4'] } : { data: ['1', '2'], nextCursor: 'next' };
        } else if (method === 'thread/read') {
          assert.equal(params.includeTurns, false);
          const status = [{ type: 'active', activeFlags: ['waitingOnApproval'] },
            { type: 'idle' }, { type: 'notLoaded' }, { type: 'active' }][params.threadId - 1];
          result = { thread: { id: params.threadId, status, name: 'PRIVATE',
            model: params.threadId === '1' ? 'gpt-5.4' : 'gpt-sk-private' } };
        }
        const out = Buffer.from(JSON.stringify({ id, result }));
        const header = out.length < 126 ? [129, out.length] : [129, 126, 0, out.length];
        socket.write(Buffer.concat([Buffer.from(header), out]));
      }
    });
  });
  env.AIRC_BRIDGE_TOKEN = token;
  const endpoint = `ws://127.0.0.1:${server.address().port}`;
  for (const bad of [endpoint + '?PRIVATE', endpoint.replace('ws://', 'ws://PRIVATE@'), endpoint + '#PRIVATE']) {
    env.AIRC_CODEX_APP_SERVER_URL = bad;
    assert.deepEqual(await print(), empty);
  }
  assert.deepEqual(methods, []);
  env.AIRC_CODEX_APP_SERVER_URL = endpoint;
  const { sessions } = await print();
  assert.deepEqual(methods, ['initialize', 'initialized', 'thread/loaded/list', 'thread/read', 'thread/read',
    'thread/loaded/list', 'thread/read', 'thread/read']);
  assert.deepEqual(sessions.map(({ id, ...rest }) => rest), [
    { provider: 'codex', state: 'blocked', model: 'gpt-5.4' },
    { provider: 'codex', state: 'idle' },
    { provider: 'codex', state: 'working' },
  ]);
  silent = true;
  env.AIRC_BRIDGE_TIMEOUT_MS = '300';
  assert.deepEqual(await print(), empty);
});
