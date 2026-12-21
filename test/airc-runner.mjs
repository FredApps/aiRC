import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const runner = new URL('../scripts/airc-runner.mjs', import.meta.url);
const token = 'airc_runner_' + 'x'.repeat(43);
const job = { id: 'run_1', lease: 'airc_lease_private', provider: 'codex',
  prompt: '--model bad\n$(echo PRIVATE) "quoted"', write: false };
const posix = { skip: !process.getuid, timeout: 12000 };

async function fixture(t, { env, offer = job, heartbeat = true, redirect = false, auth = true, code = '' }) {
  const home = fs.mkdtempSync(join(tmpdir(), 'airc-runner-'));
  const dir = fs.mkdtempSync(join(home, 'project-'));
  const calls = [], log = join(home, 'log');
  for (const name of ['codex', 'claude']) {
    fs.writeFileSync(join(home, name), `#!${process.execPath}
      const fs = require('node:fs'), args = process.argv.slice(2);
      const prompt = fs.readFileSync(0, 'utf8');
      const record = { args, prompt, cwd: process.cwd(), env: process.env };
      fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(record) + '\\n');
      if (args.includes('status')) {
        if ('${name}' === 'codex') console.error('Logged in using ${auth ? 'ChatGPT' : 'an API key'}');
        else console.log(JSON.stringify({loggedIn:true, authMethod:'${auth ? 'claude.ai' : 'api_key'}'}));
      } else {
        console.error('PRIVATE');
        ${code}
      }
    `, { mode: 0o700 });
  }
  const server = createServer(async (req, res) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/prefix/airc/api/bridge/run');
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    calls.push(body);
    if (redirect) return res.writeHead(307, { Location: '/unsafe' }).end();
    if (body.action === 'claim') {
      res.end(JSON.stringify({ job: offer }));
      offer = null;
    } else if (body.action === 'heartbeat') {
      fs.writeFileSync(join(dir, 'beat'), '');
      res.end(JSON.stringify({ ok: heartbeat }));
    } else res.end('{"ok":true}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/prefix/airc/api/bridge/report`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import {startRunner} from '${runner}';
    startRunner({url:new URL('${url}'), token:process.env.AIRC_BRIDGE_TOKEN});
  `], { env: { PATH: home, HOME: home, AIRC_RUN_DIR: dir, AIRC_RUN_PROVIDERS: 'codex,claude',
    AIRC_BRIDGE_TOKEN: token, ANTHROPIC_API_KEY: 'PRIVATE', OPENAI_API_KEY: 'PRIVATE',
    CODEX_API_KEY: 'PRIVATE', GITHUB_TOKEN: 'PRIVATE', ...env } });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
  const exited = once(child, 'exit');
  const records = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
  t.after(async () => {
    child.kill();
    await exited;
    server.close();
    server.closeAllConnections();
    const recordsBeforeCleanup = records();
    fs.rmSync(home, { recursive: true, force: true });
    assert.doesNotMatch(output, /PRIVATE|airc_runner_x/);
    for (const record of recordsBeforeCleanup) assert.doesNotMatch(JSON.stringify(record.env), /PRIVATE|airc_runner_x/);
  });
  async function waitFor(predicate) {
    for (let i = 0; i < 400; i++) {
      const result = predicate();
      if (result) return result;
      await delay(20);
    }
    assert.fail('Runner did not respond: ' + output);
  }
  const finish = () => waitFor(() => calls.find(c => c.action === 'finish'));
  return { dir, calls, records, finish, waitFor, child, exited };
}

test('Codex uses stdin, a local read-only profile and only the bounded last message', posix, async t => {
  const f = await fixture(t, { env: { AIRC_CODEX_MODEL: 'gpt-test', AIRC_RUN_SLOTS: '2' },
    code: `
      for (const text of ['PRIVATE', 'final sk-secret airc_lease_private ' + 'x'.repeat(20000)]) {
        console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}));
      }
      console.log(JSON.stringify({type:'turn.completed'}));
    ` });
  const result = await f.finish();
  const {instance, ...claim} = f.calls[0];
  assert.match(instance, /^[a-f0-9-]{36}$/);
  assert.deepEqual(claim, { action: 'claim', slots: 2, write: false, providers: ['codex','claude'],
    models: { codex: 'gpt-test', claude: 'default' } });
  assert.equal(result.success, true);
  assert.equal(result.output.length, 16000);
  assert.match(result.output, /^final \[redacted\] \[redacted\] x+$/);
  const [, { args, prompt, cwd }] = f.records();
  assert.equal(cwd, f.dir);
  assert.equal(prompt, job.prompt);
  assert.equal(args.at(-1), '-');
  assert.equal(args[args.indexOf('--model') + 1], 'gpt-test');
  assert.ok(args.includes('mcp_servers={}'));
  assert.ok(args.some(a => a.includes('":workspace_roots"={"."="read"')));
  assert.doesNotMatch(args.join(' '), /PRIVATE|dangerous/);
});

test('only locally authorized Claude writes use file editing tools', posix, async t => {
  const f = await fixture(t, { offer: { ...job, provider: 'claude', write: true },
    env: { AIRC_RUN_PROVIDERS: 'claude', AIRC_ALLOW_WRITES: '1' },
    code: `console.log(JSON.stringify({type:'result',subtype:'success',result:'done',other:'PRIVATE'}));` });
  assert.deepEqual(await f.finish(), { action: 'finish', id: job.id, lease: job.lease, success: true, output: 'done' });
  const [, { args, prompt }] = f.records();
  assert.equal(prompt, job.prompt);
  assert.ok(args.includes('--strict-mcp-config') && args.includes('--restricted'));
  assert.ok(args.includes('acceptEdits') && args.includes('Read,Glob,Grep,Edit,Write'));
  assert.doesNotMatch(args.join(' '), /Bash|--model|PRIVATE|dangerous/);
});

test('read-only Claude completes after renewing its lease', posix, async t => {
  const f = await fixture(t, { offer: { ...job, provider: 'claude' },
    env: { AIRC_ALLOW_WRITES: '1', AIRC_CLAUDE_MODEL: 'sonnet' },
    code: `const timer = setInterval(() => {
      if (!fs.existsSync('beat')) return;
      clearInterval(timer);
      console.log(JSON.stringify({type:'result',subtype:'success',result:'done'}));
    }, 30);` });
  assert.equal((await f.finish()).success, true);
  assert.deepEqual(f.calls.map(c => c.action), ['claim', 'heartbeat', 'finish']);
  const args = f.records()[1].args;
  assert.ok(args.includes('dontAsk') && args.includes('Read,Glob,Grep') && args.includes('sonnet'));
  assert.doesNotMatch(args.join(' '), /Write|Edit|Bash/);
});

for (const [name, options, count] of [
  ['unapproved writes', { offer: { ...job, write: true } }, 0],
  ['disabled providers', { env: { AIRC_RUN_PROVIDERS: 'claude' } }, 0],
  ['API key login', { auth: false }, 1],
  ['Claude API key login', { auth: false, offer: { ...job, provider: 'claude' } }, 1],
  ['malformed CLI output', { code: "console.log('PRIVATE');" }, 2],
  ['CLI failure', { code: "console.log('PRIVATE'); process.exitCode = 2;" }, 2],
]) test('fails closed on ' + name, posix, async t => {
  const f = await fixture(t, options);
  const result = await f.finish();
  assert.equal(result.success, false);
  assert.doesNotMatch(result.output, /PRIVATE/);
  assert.equal(f.records().length, count);
});

test('invalid slot count stops before claiming', posix, async t => {
  const f = await fixture(t, { env: { AIRC_RUN_SLOTS: '5' } });
  assert.notEqual((await f.exited)[0], 0);
  assert.deepEqual(f.calls, []);
});

test('refuses redirects and never invokes a CLI', posix, async t => {
  const f = await fixture(t, { redirect: true });
  await f.waitFor(() => f.calls.length);
  await delay(100);
  assert.deepEqual(f.records(), []);
});

for (const scenario of ['timeout', 'lost lease', 'signal']) {
  test('kills the CLI and its descendants on ' + scenario, posix, async t => {
    const f = await fixture(t, { heartbeat: false,
      env: { AIRC_RUN_TIMEOUT_MS: scenario === 'timeout' ? '1200' : '10000' },
      code: `
        require('node:child_process').spawn(process.execPath, ['-e',
          "setInterval(() => require('node:fs').appendFileSync('alive', '.'), 30)"]);
        setInterval(() => {}, 1000);
      ` });
    const marker = join(f.dir, 'alive');
    await f.waitFor(() => fs.existsSync(marker));
    if (scenario === 'timeout') assert.match((await f.finish()).output, /timed out/);
    if (scenario === 'signal') {
      f.child.kill('SIGINT');
      await f.exited;
    }
    if (scenario === 'lost lease') {
      const beat = await f.waitFor(() => f.calls.find(c => c.action === 'heartbeat'));
      assert.deepEqual(beat, { action: 'heartbeat', id: job.id, lease: job.lease });
      assert.equal(f.calls.filter(c => c.action === 'claim').length, 1);
    }
    await delay(150);
    const size = fs.statSync(marker).size;
    await delay(150);
    assert.equal(fs.statSync(marker).size, size);
    if (scenario !== 'timeout') assert.ok(!f.calls.some(c => c.action === 'finish'));
  });
}
