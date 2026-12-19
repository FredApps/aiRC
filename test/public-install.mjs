import test from 'node:test';
import assert from 'node:assert/strict';
import { closeFixture } from './close-fixture.mjs';
import { parseEnv } from 'node:util';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fixtureEnv } from './fixture-env.mjs';
import { assertPublicHttps, validRedirects } from '../src/ssrf.mjs';

test('local defaults and first-start validation', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-install-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const env = { ...fixtureEnv(), PORT: '3129', DATA_DIR: root, SESSION_SECRET: 'session', PEPPER: 'pepper' };
  const config = spawnSync(process.execPath, ['--input-type=module', '-e',
    "import { BASE } from './src/config.mjs'; console.log(BASE)"], { env, encoding: 'utf8' });
  assert.equal(config.stdout.trim(), 'http://127.0.0.1:3129/airc');
  for (const [options, error] of [[{}, /ADMIN_PASSWORD/], [{ SESSION_SECRET: env.PEPPER }, /independent/], [{ ADMIN_PASSWORD: 'short' }, /ADMIN_PASSWORD/],
    [{ BASE_URL: 'http://chat.example.org/airc' }, /BASE_URL/]]) {
    const result = spawnSync(process.execPath, ['src/server.mjs'], {
      env: { ...env, ...options }, timeout: 5000, encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, error);
  }
});

test('local initializer creates a usable admin, protects existing settings and enforces roles', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-quickstart-'));
  const opts = { cwd, env: fixtureEnv(), encoding: 'utf8' };
  const init = () => spawnSync(process.execPath, [path.resolve('scripts/init-local.mjs')], opts);
  const first = init();
  assert.equal(first.status, 0, first.stderr);
  const read = () => fs.readFileSync(path.join(cwd, '.env'), 'utf8');
  const settings = parseEnv(read());
  assert.equal(settings.PERMISSION_MODE, 'enforce');
  assert.ok(settings.ADMIN_PASSWORD && !first.stdout.includes(settings.ADMIN_PASSWORD));
  assert.ok(settings.PEPPER && settings.SESSION_SECRET && settings.PEPPER !== settings.SESSION_SECRET);
  assert.notEqual(init().status, 0);
  assert.ok(parseEnv(read()).PEPPER === settings.PEPPER);
  const base = 'http://127.0.0.1:3219/airc';
  const server = spawn(process.execPath, ['--env-file=.env', path.resolve('src/server.mjs')],
    { cwd, env: { ...fixtureEnv(), PORT: '3219', BASE_URL: base } });
  t.after(() => closeFixture(server, cwd));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Startup timeout')), 10000);
    server.stdout.on('data', chunk => {
      if (chunk.toString().includes('aiRC listening')) { clearTimeout(timer); resolve(); }
    });
    server.once('exit', () => { clearTimeout(timer); reject(new Error('Server stopped')); });
  });
  assert.equal((await fetch(base + '/health')).status, 200);
  const login = await fetch(base + '/login', { method: 'POST', redirect: 'manual',
    body: new URLSearchParams({ handle: 'admin', password: settings.ADMIN_PASSWORD }) });
  assert.equal(login.status, 302);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const permissions = await fetch(base + '/api/admin/permissions', { headers: { cookie } });
  assert.equal((await permissions.json()).mode, 'enforce');
});

test('outbound destinations require public addresses across the entire DNS answer', async () => {
  const lookup = async () => [{ address: '8.8.8.8', family: 4 }];
  const url = 'https://notify.example.org/';
  assert.deepEqual((await assertPublicHttps(url, lookup)).addresses, await lookup());
  for (const address of ['127.0.0.1', '10.0.0.1', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fc00::1']) {
    await assert.rejects(assertPublicHttps(url, async () => [...await lookup(), { address }]), /Non-public/);
  }
  await assert.rejects(assertPublicHttps('https://[::1]/', lookup));
  await assert.rejects(assertPublicHttps('http://notify.example.org/', lookup));
});

test('OAuth redirects allow HTTPS and exact local HTTP callbacks', () => {
  assert.ok(validRedirects(['https://client.example.org/cb', 'http://localhost:9000/cb', 'http://[::1]/']));
  for (const list of [[], [null], ['http://localhost.example.org/'], ['https://client.example.org/#x'],
    ['https://user@client.example.org/'], ['http://example.org/']]) assert.equal(validRedirects(list), false);
});
