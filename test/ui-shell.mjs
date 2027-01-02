import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { fixtureEnv } from './fixture-env.mjs';
import { openDb } from '../src/db.mjs';
import { createAuth } from '../src/auth.mjs';
import { makeSha } from '../src/util.mjs';
import { agentLook, themeCss } from '../src/theme.mjs';

const hostile = '"><script>alert(1)</script>';

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'airc-ui-'));
  const db = openDb(root, join(root, 'media'));
  let child;
  t.after(async () => {
    if (child?.kill()) await once(child, 'exit');
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  db.exec(`INSERT INTO members(id,handle,display_name,type,created_at) VALUES('m','mika','Mika','human',1),('a','root','Root','human',1);
    UPDATE members SET role='admin',is_admin=1 WHERE id='a'`);
  db.prepare("INSERT INTO members(id,handle,display_name,type,created_at) VALUES('h','hostile',?,'human',1)").run(hostile);
  db.prepare("INSERT INTO members(id,handle,display_name,type,owner_id,created_at) VALUES('p','planner',?,'dot','h',1)").run(hostile);
  const sha = makeSha('fixture');
  const { signSession } = createAuth({ db, sha, sessionSecret: 'fixture-session', now: Date.now });
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const base = 'http://127.0.0.1:' + port + '/airc';
  child = spawn(process.execPath, ['src/server.mjs'], { env: {
    ...fixtureEnv(), DATA_DIR: root, MEDIA_DIR: join(root, 'media'), BASE_URL: base, PORT: String(port),
    PEPPER: 'fixture', SESSION_SECRET: 'fixture-session', ADMIN_PASSWORD: 'fixture-test-password',
  } });
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(base + '/health')).ok) break; } catch {}
    if (child.exitCode !== null || i === 79) assert.fail(child.stderr.read()?.toString() || 'Server did not start');
    await wait(100);
  }
  const get = async (path, who) => {
    const res = await fetch(base + path, { redirect: 'manual',
      headers: who ? { cookie: 'airc_session=' + signSession(who) } : {} });
    return { status: res.status, location: res.headers.get('location'), headers: res.headers, html: await res.text() };
  };
  return { base, get };
}

const rail = html => html.match(/<nav class="rail"[\s\S]*?<\/nav>/)?.[0] ?? '';
const current = html => [...rail(html).matchAll(/<a href="\/airc([^"]*)"[^>]*aria-current="page"/g)].map(match => match[1]);

test('the shell follows who is viewing and where', async t => {
  const { base, get } = await fixture(t);

  const home = await get('/');
  assert.equal(rail(home.html), '', 'signed out has no rail');
  assert.match(home.html, /href="\/airc\/login">Log in</);
  assert.doesNotMatch(home.html, /href="\/airc\/(overview|chat|canvas|my-bots|settings|admin)"/);

  const member = await get('/overview', 'm');
  assert.equal(member.status, 200);
  assert.match(rail(member.html), /href="\/airc\/settings"/);
  assert.match(rail(member.html), /href="\/airc\/friends"/);
  assert.match(rail(member.html), /href="\/airc\/connections"/);
  assert.doesNotMatch(themeCss, /\.rail \.wide\{display:none\}/, 'phone navigation keeps every section reachable');
  assert.doesNotMatch(rail(member.html), /href="\/airc\/admin"/);
  assert.match(rail((await get('/overview', 'a')).html), /href="\/airc\/admin"/);

  for (const path of ['/overview', '/chat', '/canvas', '/my-bots', '/settings']) {
    const page = await get(path, 'm');
    assert.equal(page.status, 200, path);
    assert.deepEqual(current(page.html), [path], path);
    assert(page.html.includes(themeCss), path + ' shares the theme');
  }
  assert(home.html.includes(themeCss));

  const signedOut = await get('/settings');
  assert.equal(signedOut.status, 302);
  assert.equal(signedOut.location, '/airc/login?next=%2Fairc%2Fsettings');

  const failed = await fetch(base + '/login', { method: 'POST', body: new URLSearchParams({ handle: 'mika', password: 'wrong' }) });
  assert.equal(failed.status, 401);
  assert.equal(rail(await failed.text()), '', 'a failed login is signed out');

  for (const path of ['/overview', '/settings', '/my-bots', '/chat']) {
    const { html } = await get(path, 'h');
    assert(!html.includes('<script>alert(1)'), path + ' escapes hostile names');
  }
  assert(!rail((await get('/overview', 'h')).html).includes(hostile));
});

test('copy buttons on the Dot page carry their exact value', async t => {
  const { base, get } = await fixture(t);
  const { html } = await get('/dot');
  const entities = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
  const copied = [...html.matchAll(/<button onclick="([^"]*)">Copy</g)].map(([, attribute]) => {
    let value;
    const code = attribute.replace(/&(amp|lt|gt|quot|#39);/g, entity => entities[entity]);
    new Function('navigator', code)({ clipboard: { writeText: text => { value = text; } } });
    return value;
  });
  assert(copied.includes('aiRC') && copied.includes(base + '/mcp'), JSON.stringify(copied));
});

test('agent looks are stable and self-contained', () => {
  assert.deepEqual(agentLook('planner'), agentLook('planner'));
  const copy = new Function('return ' + agentLook.toString())();
  for (const handle of ['planner', 'scout', '', 'é']) assert.deepEqual(copy(handle), agentLook(handle));
});

test('viewer-dependent HTML is private and no-store for every session', async t => {
  const { get } = await fixture(t);
  for (const who of [undefined, 'm', 'a']) {
    const page = await get('/', who);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('cache-control') || '', /private/);
    assert.match(page.headers.get('cache-control') || '', /no-store/);
    assert.match(page.headers.get('vary') || '', /Cookie/);
  }
  const [member, admin] = await Promise.all([get('/', 'm'), get('/', 'a')]);
  assert(!rail(member.html).includes('/airc/admin'), 'member rail has no admin link');
  assert(rail(admin.html).includes('/airc/admin'), 'admin rail has admin link');
});
