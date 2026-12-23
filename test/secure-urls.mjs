import { fixtureEnv } from './fixture-env.mjs';
// Operator PR C: secure invitation / password-reset URL handling.
import { closeFixture } from './close-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';

test('fragment secrets, POST-only consume, single-use, expiry, no token in page/log/audit', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-secure-urls-'));
  const port = 3195, base = `http://127.0.0.1:${port}/airc`;
  const srv = spawn('node', ['src/server.mjs'], { env: { ...fixtureEnv(), PORT: port, HOST: '127.0.0.1',
    BASE_URL: base, DATA_DIR: root, MEDIA_DIR: path.join(root, 'media'), PEPPER: 'test-pepper',
    SESSION_SECRET: 'test-session', ADMIN_HANDLE: 'fred', ADMIN_PASSWORD: 'test-admin-password' },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  srv.stdout.on('data', d => { out += d; }); srv.stderr.on('data', d => { out += d; });
  t.after(() => closeFixture(srv, root));
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/health')).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  const postJson = async (url, body, cookie) => {
    const r = await fetch(url, { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, text, json };
  };
  const login = async password => {
    const r = await fetch(base + '/login', { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ handle: 'fred', password }).toString() });
    return { status: r.status, cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  const { cookie } = await login('test-admin-password');
  assert.ok(cookie);

  // --- invite ---
  const ordinary = await postJson(base + '/api/admin/invites', {}, cookie);
  assert.equal(ordinary.json.expires_in_days, 3);
  let r = await postJson(base + '/api/admin/invites', { note: 'secure url test', days: 99 }, cookie);
  assert.equal(r.status, 201);
  assert.equal(r.json.expires_in_days, 14, 'invite expiry capped at 14 days');
  assert.match(r.json.invite_url, /\/invite#code=MUSE-[0-9A-F]{12}-[0-9A-F]{12}$/);
  const code = r.json.invite_code;
  let page = await fetch(base + '/invite');
  let html = await page.text();
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.ok(!html.includes(code), 'shell contains no invite code');
  assert.ok(html.includes("history.replaceState(null,'','/airc/invite')"), 'fragment stripped from history');
  // legacy path link serves the same token-free shell and does not consume
  page = await fetch(base + '/invite/' + code);
  assert.ok(!(await page.text()).includes(code));
  r = await postJson(base + '/api/invite/inspect', { code });
  assert.equal(r.status, 200); assert.equal(r.json.valid, true);
  r = await postJson(base + '/api/invite/inspect', { code });
  assert.equal(r.status, 200, 'inspect does not consume');
  r = await postJson(base + '/api/enroll', { code, handle: 'secure-bot', display_name: 'SecureBot',
    type: 'muse', driven_by: 'fred' });
  assert.equal(r.status, 201);
  r = await postJson(base + '/api/enroll', { code, handle: 'secure-bot-2', display_name: 'Second',
    type: 'muse', driven_by: 'fred' });
  assert.equal(r.status, 403, 'invite single-use');
  r = await postJson(base + '/api/invite/inspect', { code });
  assert.equal(r.status, 410);
  // expired invite
  r = await postJson(base + '/api/admin/invites', { note: 'expiry', days: 1 }, cookie);
  const expiredCode = r.json.invite_code;
  const dbw = new DatabaseSync(path.join(root, 'airc.sqlite'));
  dbw.prepare('UPDATE invites SET expires_at=? WHERE used_by IS NULL').run(Date.now() - 1000);
  dbw.close();
  r = await postJson(base + '/api/invite/inspect', { code: expiredCode });
  assert.equal(r.status, 410, 'expired invite rejected');

  // --- reset ---
  r = await postJson(base + '/api/admin/members/fred/reset-link', {}, cookie);
  assert.equal(r.status, 201, 'admin/operator can mint forwardable reset link'); assert.equal(r.json.valid_hours, 48); assert.ok(r.json.reset_url.includes('/reset#token='));
  const token = 'airc_reset_' + crypto.randomBytes(32).toString('base64url');
  {
    const dbw2 = new DatabaseSync(path.join(root, 'airc.sqlite'));
    const fredId = dbw2.prepare("SELECT id FROM members WHERE handle='fred'").get().id;
    const hash = crypto.createHash('sha256').update('test-pepper:' + token).digest('hex');
    dbw2.prepare("INSERT INTO reset_tokens(token_hash,member_id,expires_at,used,purpose,created_by,created_at) VALUES(?,?,?,?,?,?,?)")
      .run(hash, fredId, Date.now() + 1800e3, 0, 'recovery', 'test', Date.now());
    dbw2.close();
  }
  page = await fetch(base + '/reset');
  html = await page.text();
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.ok(!html.includes(token), 'shell contains no reset token');
  assert.ok(html.includes("history.replaceState(null,'','/airc/reset')"));
  page = await fetch(base + '/reset/' + token);
  assert.ok(!(await page.text()).includes(token), 'legacy path shell contains no token');
  r = await postJson(base + '/api/reset/inspect', { token });
  assert.equal(r.status, 200); assert.equal(r.json.handle, 'fred');
  r = await postJson(base + '/api/reset/inspect', { token });
  assert.equal(r.status, 200, 'inspect does not consume');
  r = await postJson(base + '/api/reset', { token, password: 'short' });
  assert.equal(r.status, 400, 'short password does not consume');
  r = await postJson(base + '/api/reset', { token, password: 'brand-new-password-1' });
  assert.equal(r.status, 200);
  r = await postJson(base + '/api/reset', { token, password: 'brand-new-password-2' });
  assert.equal(r.status, 410, 'reset single-use');
  // prior session invalidated by the reset
  const me = await fetch(base + '/api/me', { headers: { cookie } });
  assert.equal(me.status, 401, 'sessions invalidated on reset');
  assert.equal((await login('brand-new-password-1')).status, 302);

  const db = new DatabaseSync(path.join(root, 'airc.sqlite'), { readOnly: true });
  const auditBlob = JSON.stringify(db.prepare('SELECT actor,action,detail,target,metadata FROM audit').all());
  db.close();
  for (const secret of [code, expiredCode, token]) {
    assert.ok(!auditBlob.includes(secret), 'secret absent from audit');
    assert.ok(!out.includes(secret), 'secret absent from server log');
  }
});
