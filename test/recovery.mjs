import { fixtureEnv } from './fixture-env.mjs';
// Operator PR D: verified recovery email + operator-assisted recovery.
import { closeFixture } from './close-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

test('verified recovery email, operator trigger, generic responses, limits', async t => {
  const emails = [];
  const resend = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => { emails.push(JSON.parse(body)); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
  });
  await new Promise(r => resend.listen(3193, '127.0.0.1', r));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-recovery-'));
  const port = 3192, base = `http://127.0.0.1:${port}/airc`;
  const srv = spawn('node', ['src/server.mjs'], { env: { ...fixtureEnv(), PORT: port, HOST: '127.0.0.1',
    BASE_URL: base, DATA_DIR: root, MEDIA_DIR: path.join(root, 'media'), PEPPER: 'test-pepper',
    SESSION_SECRET: 'test-session', ADMIN_HANDLE: 'fred', ADMIN_PASSWORD: 'test-admin-password',
    RESEND_API_KEY: 'test-resend-key', RESEND_API_URL: 'http://127.0.0.1:3193/emails' },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  srv.stdout.on('data', d => { out += d; }); srv.stderr.on('data', d => { out += d; });
  t.after(() => closeFixture(srv, root, resend));
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/health')).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  const postJson = async (url, body, cookie) => {
    const r = await fetch(url, { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body ?? {}) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, text, json };
  };
  const login = async (handle, password) => {
    const r = await fetch(base + '/login', { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ handle, password }).toString() });
    return { status: r.status, cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  const tokenFrom = email => decodeURIComponent(email.text.match(/#token=([^\s]+)/)[1]);
  const lastEmailTo = addr => [...emails].reverse().find(e => e.to.includes(addr));

  const fred = await login('fred', 'test-admin-password');
  for (const [handle, admin] of [['alice', false], ['bob', false], ['carol', true], ['dave', false]])
    assert.equal((await postJson(base + '/api/admin/members',
      { handle, display_name: handle, type: 'human', password: handle + '-password-123', admin }, fred.cookie)).status, 201);

  async function verifyRecovery(handle, password, email) {
    const { cookie } = await login(handle, password);
    const before = emails.length;
    const r = await postJson(base + '/api/me/recovery-email', { email }, cookie);
    assert.equal(r.status, 202);
    assert.equal(emails.length, before + 1, 'verification email delivered via Resend');
    const mail = lastEmailTo(email);
    assert.ok(mail.text.includes('/verify-email#token='), 'verification secret in fragment');
    const token = tokenFrom(mail);
    const shell = await (await fetch(base + '/verify-email')).text();
    assert.ok(!shell.includes(token), 'verify shell carries no token');
    assert.equal((await postJson(base + '/api/verify-email', { token })).status, 200);
    assert.equal((await postJson(base + '/api/verify-email', { token })).status, 410, 'verification single-use');
    const status = await fetch(base + '/api/me/recovery-email', { headers: { cookie } });
    assert.deepEqual(await status.json(), { recovery_email: email, verified: true, pending: false });
    return cookie;
  }

  // alice: verify, then operator recovery cannot change destination
  let aliceCookie = await verifyRecovery('alice', 'alice-password-123', 'alice@example.com');
  let r = await postJson(base + '/api/admin/members/alice/recovery',
    { email: 'attacker@example.com', destination: 'attacker@example.com' }, fred.cookie);
  assert.equal(r.status, 202);
  const genericBody = r.text;
  assert.ok(!r.text.includes('alice@example.com') && !r.text.includes('token'), 'generic operator response');
  assert.ok(!lastEmailTo('attacker@example.com'), 'operator cannot change destination');
  let mail = lastEmailTo('alice@example.com');
  assert.ok(mail.text.includes('/reset#token=') && mail.text.includes('30 minutes'));
  let token = tokenFrom(mail);
  { // 30-minute expiry recorded in DB
    const db = new DatabaseSync(path.join(root, 'airc.sqlite'), { readOnly: true });
    const row = db.prepare("SELECT expires_at, created_at, purpose, created_by FROM reset_tokens WHERE purpose='recovery' ORDER BY created_at DESC LIMIT 1").get();
    db.close();
    assert.equal(row.expires_at - row.created_at, 30 * 60e3);
    assert.equal(row.created_by, 'fred');
  }
  assert.equal((await postJson(base + '/api/reset', { token, password: 'alice-new-password-1' })).status, 200);
  assert.equal((await postJson(base + '/api/reset', { token, password: 'alice-new-password-x' })).status, 410, 'recovery single-use');
  assert.equal((await fetch(base + '/api/me', { headers: { cookie: aliceCookie } })).status, 401,
    'sessions invalidated on recovery reset');
  aliceCookie = (await login('alice', 'alice-new-password-1')).cookie;
  assert.ok(aliceCookie);

  // replacement invalidates prior token
  await postJson(base + '/api/admin/members/alice/recovery', {}, fred.cookie);
  const staleToken = tokenFrom(lastEmailTo('alice@example.com'));
  await postJson(base + '/api/admin/members/alice/recovery', {}, fred.cookie);
  const freshToken = tokenFrom(lastEmailTo('alice@example.com'));
  assert.notEqual(staleToken, freshToken);
  assert.equal((await postJson(base + '/api/reset/inspect', { token: staleToken })).status, 410,
    'replacement invalidates prior recovery token');
  assert.equal((await postJson(base + '/api/reset/inspect', { token: freshToken })).status, 200);

  // rate limit: 3 recovery issuances/hour/member, 4th is generic + silent
  const emailCount = emails.length;
  r = await postJson(base + '/api/admin/members/alice/recovery', {}, fred.cookie);
  assert.equal(r.status, 202); assert.equal(r.text, genericBody);
  assert.equal(emails.length, emailCount, 'rate-limited recovery sends nothing');

  // generic responses: unknown, no verified email, human admin
  await verifyRecovery('carol', 'carol-password-123', 'carol@example.com');
  const beforeGeneric = emails.length;
  for (const handle of ['no-such-user', 'dave', 'carol']) {
    r = await postJson(base + `/api/admin/members/${handle}/recovery`, {}, fred.cookie);
    assert.equal(r.status, 202, handle);
    assert.equal(r.text, genericBody, 'identical generic response for ' + handle);
  }
  assert.equal(emails.length, beforeGeneric,
    'no delivery for unknown / unverified / human-admin (operator cannot recover human admin)');

  // unverified contact email is never a recovery destination; forgot is generic
  {
    const dbw = new DatabaseSync(path.join(root, 'airc.sqlite'));
    dbw.prepare("UPDATE members SET email='dave@example.com' WHERE handle='dave'").run();
    dbw.close();
  }
  const forgot = async handle => {
    const res = await fetch(base + '/forgot', { method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ handle }).toString() });
    return { status: res.status, text: await res.text() };
  };
  const beforeForgot = emails.length;
  const fgDave = await forgot('dave');
  const fgUnknown = await forgot('no-such-user');
  assert.equal(fgDave.status, 200); assert.equal(fgDave.text, fgUnknown.text, 'forgot generic');
  assert.equal(emails.length, beforeForgot, 'unverified email receives no recovery link');

  // bob: self-service forgot to verified address; changing verified address
  // invalidates the outstanding recovery token
  await verifyRecovery('bob', 'bob-password-123', 'bob@example.com');
  await forgot('bob');
  const bobToken = tokenFrom(lastEmailTo('bob@example.com'));
  assert.equal((await postJson(base + '/api/reset/inspect', { token: bobToken })).status, 200);
  await verifyRecovery('bob', 'bob-password-123', 'bob-new@example.com');
  assert.equal((await postJson(base + '/api/reset/inspect', { token: bobToken })).status, 410,
    'verified-address replacement invalidates prior recovery tokens');

  // human admin can still self-recover via verified email (not via operator)
  await forgot('carol');
  assert.ok(lastEmailTo('carol@example.com').text.includes('/reset#token='));

  // no secrets in audit or server log
  const db = new DatabaseSync(path.join(root, 'airc.sqlite'), { readOnly: true });
  const auditBlob = JSON.stringify(db.prepare('SELECT actor,action,detail,target,metadata FROM audit').all());
  const recoveryEvents = db.prepare("SELECT action, category FROM audit WHERE category='recovery'").all();
  db.close();
  assert.ok(recoveryEvents.length >= 8, 'structured recovery audit events recorded');
  for (const secret of [token, staleToken, freshToken, bobToken]) {
    assert.ok(!auditBlob.includes(secret), 'recovery token absent from audit');
    assert.ok(!out.includes(secret), 'recovery token absent from server log');
  }
  assert.ok(!auditBlob.includes('alice@example.com'), 'recovery address local-part absent from audit');
});
