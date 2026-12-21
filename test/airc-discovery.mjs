import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const posix = { skip: !process.getuid };
const helper = join(import.meta.dirname, '../scripts/airc-discovery.mjs');
const bridge = join(import.meta.dirname, '../scripts/airc-bridge.mjs');
const payload = (hook_event_name, extra) => JSON.stringify({
  session_id: 'PRIVATE-id', hook_event_name, cwd: '/PRIVATE', prompt: 'PRIVATE',
  transcript_path: '/PRIVATE', tool_response: 'PRIVATE', ...extra,
});

function fixture(t) {
  const home = fs.mkdtempSync(join(tmpdir(), 'airc-discovery-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: home };
  const dir = join(home, '.airc-bridge');
  function run(args, input = '', expected = 0, exe = process.execPath) {
    const { status, stdout, stderr } = spawnSync(exe, args, {
      cwd: home, env, input, encoding: 'utf8', timeout: 6000,
    });
    assert.doesNotMatch(stdout + stderr, /PRIVATE/);
    assert.equal(status, expected, stderr);
    return stdout;
  }
  const hook = (provider, event, extra) =>
    assert.equal(run([bridge, '--hook', provider], payload(event, extra)), '');
  const sessions = () => JSON.parse(run([bridge, '--print'])).sessions;
  return { home, env, dir, run, hook, sessions };
}

test('discovery never installs hooks implicitly or caches free-form model aliases', posix, t => {
  const { home, dir, hook, sessions } = fixture(t);
  assert.deepEqual(sessions(), []);
  assert.deepEqual(fs.readdirSync(home), []);
  hook('codex', 'SessionStart', { model: 'gpt-5.4-sk-private' });
  hook('claude', 'SessionStart', { model: 'claude-sonnet-private' });
  for (const item of sessions()) assert.ok(!Object.hasOwn(item, 'model'));
  hook('codex', 'SessionStart', { model: 'claude-sonnet-4-6' });
  hook('claude', 'SessionStart', { model: 'gpt-5.4' });
  const discovered = sessions();
  assert.equal(discovered.length, 2);
  for (const session of discovered) assert.ok(!Object.hasOwn(session, 'model'));
  assert.deepEqual(fs.readdirSync(home), ['.airc-bridge']);
  for (const file of fs.readdirSync(dir)) {
    assert.deepEqual(JSON.parse(fs.readFileSync(join(dir, file))), { state: 'idle' });
  }
});

test('private sessions follow lifecycle events and match native provider ids', posix, t => {
  const { home, dir, hook, sessions } = fixture(t);
  const id = p => createHash('sha256').update(p + ':PRIVATE-id').digest('base64url');
  const claude = { provider: 'claude', id: id('claude'), state: 'idle', model: 'claude-sonnet-4-6' };
  hook('claude', 'SessionStart', { model: claude.model });
  hook('codex', 'UserPromptSubmit', { model: '/PRIVATE' });
  assert.deepEqual(sessions().sort((a, b) => a.provider.localeCompare(b.provider)),
    [claude, { provider: 'codex', id: id('codex'), state: 'working' }]);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  for (const name of fs.readdirSync(dir)) {
    assert.equal(fs.statSync(join(dir, name)).mode & 0o777, 0o600);
    assert.doesNotMatch(name + fs.readFileSync(join(dir, name)), /PRIVATE/);
  }
  hook('codex', 'SessionEnd');
  for (const [event, state] of Object.entries({
    UserPromptSubmit: 'working', PermissionRequest: 'blocked', PostToolUse: 'working',
    Interrupt: 'idle', PostToolUseFailure: 'working', StopFailure: 'idle', Stop: 'idle',
  })) {
    hook('claude', event);
    assert.deepEqual(sessions(), [{ ...claude, state }]);
  }
  hook('claude', 'PermissionRequest', { agent_id: 'subagent' });
  hook('claude', 'Unknown');
  assert.deepEqual(sessions(), [claude]);
  const tool = join(home, 'claude');
  fs.writeFileSync(tool, `#!${process.execPath}\nconsole.log('[{"sessionId":"PRIVATE-id","status":"busy"}]')`, { mode: 0o700 });
  assert.deepEqual(sessions(), [{ ...claude, state: 'working' }]);
  fs.unlinkSync(tool);
  hook('claude', 'SessionEnd');
  assert.deepEqual(sessions(), []);
});

test('native state and model override hook values independently when known', posix, t => {
  const { home, env, hook, sessions } = fixture(t);
  const id = createHash('sha256').update('claude:PRIVATE-id').digest('base64url');
  const cached = { id, provider: 'claude', state: 'blocked', model: 'claude-sonnet-5-5' };
  hook('claude', 'SessionStart', { model: cached.model });
  hook('claude', 'PermissionRequest');
  fs.writeFileSync(join(home, 'claude'), `#!${process.execPath}\nconsole.log(process.env.AGENTS)`, { mode: 0o700 });
  env.AGENTS = JSON.stringify([{ sessionId: 'PRIVATE-id', status: 'idle' }]);
  assert.deepEqual(sessions(), [{ ...cached, state: 'idle' }]);
  env.AGENTS = JSON.stringify([{ sessionId: 'PRIVATE-id', model: 'claude-opus-4-6' }]);
  assert.deepEqual(sessions(), [{ ...cached, model: 'claude-opus-4-6' }]);
  env.AGENTS = JSON.stringify([{ sessionId: 'PRIVATE-id', model: '/PRIVATE' }]);
  assert.deepEqual(sessions(), [cached]);
});

test('rejects unsafe caches, invalid inputs, and stale or tampered records', posix, t => {
  const { home, dir, run, hook, sessions } = fixture(t);
  const args = [bridge, '--hook', 'codex'];
  for (const input of ['{PRIVATE', payload('Stop', { session_id: '' }), 'x'.repeat(1_048_577)])
    run(args, input, 1);
  fs.symlinkSync(home, dir);
  run(args, payload('SessionStart'), 1);
  fs.unlinkSync(dir);
  hook('codex', 'SessionStart');
  const file = join(dir, fs.readdirSync(dir)[0]);
  fs.writeFileSync(file, '{"state":"idle","model":"/PRIVATE","extra":"PRIVATE"}');
  assert.deepEqual(Object.keys(sessions()[0]).sort(), ['id', 'provider', 'state']);
  fs.chmodSync(dir, 0o755);
  assert.deepEqual(sessions(), []);
  run(args, payload('Stop'), 1);
  fs.chmodSync(dir, 0o700);
  fs.chmodSync(file, 0o644);
  assert.deepEqual(sessions(), []);
  fs.chmodSync(file, 0o600);
  fs.utimesSync(file, new Date(), new Date(Date.now() - 16 * 60_000));
  assert.deepEqual(sessions(), []);
  assert.ok(!fs.existsSync(file));
  const target = join(home, 'target');
  fs.writeFileSync(target, '{"state":"idle"}', { mode: 0o600 });
  fs.symlinkSync(target, file);
  assert.deepEqual(sessions(), []);
  hook('codex', 'UserPromptSubmit');
  assert.equal(fs.readFileSync(target, 'utf8'), '{"state":"idle"}');
});

for (const provider of ['codex', 'claude']) {
  test(provider + ' installer preserves other hooks, settings and trust', posix, t => {
    const { home, env, run, sessions } = fixture(t);
    const dir = join(home, '.' + provider);
    const file = join(dir, provider === 'codex' ? 'hooks.json' : 'settings.json');
    const install = [helper, '--install', provider];
    const uninstall = [helper, '--uninstall', provider];
    run(uninstall);
    assert.ok(!fs.existsSync(dir));
    fs.mkdirSync(dir, { mode: 0o700 });
    const original = { description: 'PRIVATE', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'keep' }] }] } };
    fs.writeFileSync(file, JSON.stringify(original), { mode: 0o600 });
    run(install);
    const installed = fs.readFileSync(file, 'utf8');
    run(install);
    assert.equal(fs.readFileSync(file, 'utf8'), installed);
    const { hooks } = JSON.parse(installed);
    assert.deepEqual(hooks.Stop[0], original.hooks.Stop[0]);
    assert.equal(hooks.Stop.length, 2);
    assert.ok(hooks.SessionEnd && hooks.Interrupt && hooks.PermissionRequest);
    assert.equal(!!hooks.StopFailure, provider === 'claude');
    assert.deepEqual(fs.readdirSync(dir), [file.slice(dir.length + 1)]);
    run(['-c', hooks.SessionStart[0].hooks[0].command], payload('SessionStart'), 0, '/bin/sh');
    assert.equal(sessions()[0].provider, provider);
    run(uninstall);
    run(uninstall);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), original);
    for (const bad of ['{PRIVATE', '{"hooks":{"Stop":{}}}', '{"hooks":null}']) {
      fs.writeFileSync(file, bad);
      run(install, '', 1);
      assert.equal(fs.readFileSync(file, 'utf8'), bad);
    }
    const custom = join(home, 'custom');
    env[provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'] = custom;
    run(install);
    const target = join(custom, provider === 'codex' ? 'hooks.json' : 'settings.json');
    const before = fs.readFileSync(target, 'utf8');
    fs.renameSync(target, file);
    fs.symlinkSync(file, target);
    run(uninstall, '', 1);
    assert.ok(fs.lstatSync(target).isSymbolicLink());
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  });
}
