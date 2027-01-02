import { fixtureEnv } from './fixture-env.mjs';
// My Bots is owner-only. The web rename and profile routes must refuse a human
// admin, a foreign owner, the signed-in human's own login, and a bot whose owner
// changed while the form body was still arriving. Refusals change nothing and
// look the same for foreign and missing handles.
import { closeFixture } from './close-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PASSWORD = 'my-bots-owner-password';

async function startServer(t, port) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-mybots-'));
  const base = `http://127.0.0.1:${port}/airc`;
  const srv = spawn('node', ['src/server.mjs'], { env: { ...fixtureEnv(), PORT: port, HOST: '127.0.0.1',
    BASE_URL: base, DATA_DIR: root, MEDIA_DIR: path.join(root, 'media'), PEPPER: 'test-pepper',
    SESSION_SECRET: 'test-session', ADMIN_HANDLE: 'fred', ADMIN_NAME: 'Fred',
    ADMIN_PASSWORD: 'test-admin-password' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  srv.stdout.on('data', d => { out += d; }); srv.stderr.on('data', d => { out += d; });
  t.after(() => closeFixture(srv, root));
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/health')).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  const req = async (method, url, { cookie, form } = {}) => {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    if (form) headers['content-type'] = 'application/x-www-form-urlencoded';
    const r = await fetch(url, { method, redirect: 'manual', headers,
      body: form ? new URLSearchParams(form).toString() : undefined });
    return { status: r.status, text: await r.text(), location: r.headers.get('location') };
  };
  const login = async (handle, password) => {
    const r = await fetch(base + '/login', { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ handle, password }).toString() });
    return r.headers.get('set-cookie')?.split(';')[0];
  };
  // Form body sent in two halves; `midway` runs while the server is still waiting for the rest.
  const sendHeld = (url, cookie, body, midway) => new Promise((resolve, reject) => {
    const rq = http.request(url, { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded',
      'content-length': Buffer.byteLength(body) } }, res => {
      let text = ''; res.on('data', d => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    rq.on('error', reject);
    const cut = Math.floor(body.length / 2);
    rq.write(body.slice(0, cut));
    setTimeout(async () => {
      try { await midway(); rq.end(body.slice(cut)); } catch (e) { reject(e); }
    }, 100);
  });
  const sql = (query, ...args) => {
    const db = new DatabaseSync(path.join(root, 'airc.sqlite'), { readOnly: true });
    try { return db.prepare(query).all(...args); } finally { db.close(); }
  };
  return { base, root, req, login, sendHeld, sql, out: () => out };
}

test('My Bots routes are owner-only and atomic', async t => {
  const S = await startServer(t, 3304);
  const { base, req, login, sendHeld, sql } = S;
  const fredCookie = await login('fred', 'test-admin-password');
  assert.ok(fredCookie, S.out());
  const makeMember = async (handle, type, extra = {}) => {
    const r = await fetch(base + '/api/admin/members', { method: 'POST',
      headers: { cookie: fredCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ handle, display_name: handle, type, ...extra }) });
    assert.equal(r.status, 201, await r.text());
  };
  await makeMember('alice', 'human', { password: PASSWORD });
  await makeMember('bob', 'human', { password: PASSWORD });
  await makeMember('alicebot', 'muse', { owner_handle: 'alice' });
  await makeMember('alicebot2', 'muse', { owner_handle: 'alice' });
  await makeMember('bobbot', 'muse', { owner_handle: 'bob' });
  await makeMember('opbot', 'muse', { owner_handle: 'fred', role: 'operator' });
  const aliceCookie = await login('alice', PASSWORD);
  const bobCookie = await login('bob', PASSWORD);
  assert.ok(aliceCookie && bobCookie, 'members sign in');

  const row = handle => sql('SELECT handle,display_name,bio,owner_id FROM members WHERE handle=?', handle)[0];
  const fredId = sql("SELECT id FROM members WHERE handle='fred'")[0].id;
  const bobId = sql("SELECT id FROM members WHERE handle='bob'")[0].id;

  // ---- rename ----
  let r = await req('POST', base + '/my-bots/bobbot/rename', { cookie: fredCookie, form: { display_name: 'Pwned', new_handle: 'pwned-bot' } });
  assert.equal(r.status, 403, 'a human admin cannot rename a bot it does not own');
  assert.equal(row('bobbot').display_name, 'bobbot', 'refused rename changes nothing');
  const missing = await req('POST', base + '/my-bots/nosuchbot/rename', { cookie: fredCookie, form: { display_name: 'x', new_handle: 'x-bot' } });
  assert.equal(missing.status, 403, 'missing handle gets the same refusal');
  assert.equal(missing.text, r.text, 'foreign and missing handles are indistinguishable');
  r = await req('POST', base + '/my-bots/fred/rename', { cookie: fredCookie, form: { display_name: 'Fred X', new_handle: 'fredx' } });
  assert.equal(r.status, 403, 'a human cannot rename its own login through My Bots');
  assert.equal(row('fred').display_name, 'Fred', 'own login unchanged');
  r = await req('POST', base + '/my-bots/alicebot/rename', { cookie: bobCookie, form: { display_name: 'Nope', new_handle: 'nope-bot' } });
  assert.equal(r.status, 403, 'a foreign human owner cannot rename');
  assert.equal(row('alicebot').display_name, 'alicebot');
  r = await req('POST', base + '/my-bots/opbot/rename', { cookie: fredCookie, form: { display_name: 'Op Bot', new_handle: 'opbot2' } });
  assert.equal(r.status, 302, 'fred, as owner, renames its own operator bot: ' + r.text);
  assert.equal(row('opbot2').owner_id, fredId, 'renamed bot keeps its owner');
  r = await req('POST', base + '/my-bots/alicebot/rename', { cookie: aliceCookie, form: { display_name: 'Alice Bot', new_handle: 'alicebot' } });
  assert.equal(r.status, 302, 'the owner renames its own bot: ' + r.text);
  assert.equal(row('alicebot').display_name, 'Alice Bot');

  // ---- profile ----
  r = await req('POST', base + '/my-bots/alice/profile', { cookie: aliceCookie, form: { bio: 'self human' } });
  assert.equal(r.status, 403, 'the web bot-profile route never edits a human profile');
  assert.equal(row('alice').bio, '', 'human bio unchanged');
  r = await req('POST', base + '/my-bots/bobbot/profile', { cookie: fredCookie, form: { bio: 'admin web edit' } });
  assert.equal(r.status, 403, 'a human admin cannot edit another owner\'s bot');
  assert.equal(row('bobbot').bio, '');
  r = await req('POST', base + '/my-bots/alicebot/profile', { cookie: aliceCookie, form: { bio: 'owner bio', capabilities: 'triage' } });
  assert.equal(r.status, 302, 'owner edits its bot profile: ' + r.text);
  assert.equal(row('alicebot').bio, 'owner bio');
  r = await req('POST', base + '/my-bots/alicebot/profile', { cookie: aliceCookie, form: { bio: 'x'.repeat(501) } });
  assert.equal(r.status, 400, 'over-length bio is refused');
  assert.equal(row('alicebot').bio, 'owner bio', 'refused length changes nothing');

  // ---- held body: the owner changes while the form body is still arriving ----
  const transferTo = owner => () => req('POST', base + '/admin/members/' + (owner.bot) + '/driven-by',
    { cookie: fredCookie, form: { owner_handle: owner.to } });
  let held = await sendHeld(base + '/my-bots/alicebot2/profile', aliceCookie, 'bio=late+write',
    transferTo({ bot: 'alicebot2', to: 'bob' }));
  assert.equal(held.status, 403, 'profile write refused after the bot moved to bob: ' + held.text);
  assert.equal(row('alicebot2').owner_id, bobId, 'the transfer took effect');
  assert.equal(row('alicebot2').bio, '', 'no profile write landed');

  held = await sendHeld(base + '/my-bots/alicebot/rename', aliceCookie, 'display_name=Held&new_handle=held-bot',
    transferTo({ bot: 'alicebot', to: 'bob' }));
  assert.equal(held.status, 403, 'rename refused after the bot moved to bob: ' + held.text);
  assert.equal(row('held-bot'), undefined, 'no rename was written');
  assert.equal(row('alicebot').owner_id, bobId, 'transfer took effect');
});
