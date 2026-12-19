import { fixtureEnv } from './fixture-env.mjs';
// Operator PR F: human-admin MFA grace/enrollment, recovery codes,
// operator cannot disable/replace another member's MFA.
import { closeFixture } from './close-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { totpCode, b32encode } from '../src/util.mjs';
import { generateRecoveryCodes, normalizeRecoveryCode, mfaState } from '../src/mfa.mjs';

test('recovery code generation and MFA state', () => {
  const codes = generateRecoveryCodes();
  assert.equal(codes.length, 10);
  assert.equal(new Set(codes).size, 10);
  for (const c of codes) assert.match(c, /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.equal(normalizeRecoveryCode(codes[0].toLowerCase()), codes[0].replaceAll('-', ''));
  const admin = { type: 'human', is_admin: 1, totp_secret: '', mfa_grace_until: 1000 };
  assert.equal(mfaState(admin, 999).restricted, false, 'inside grace');
  assert.equal(mfaState(admin, 1000).restricted, true, 'grace expired');
  assert.equal(mfaState({ ...admin, totp_secret: 'X' }, 2000).restricted, false, 'enrolled');
  assert.equal(mfaState({ type: 'muse', is_admin: 1, totp_secret: '', mfa_grace_until: 1 }, 2000).required, false,
    'non-human admin/operator is not human-admin MFA');
});

test('grace, restricted session, enrollment, recovery codes, replace, operator denial', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-mfa-'));
  const port = 3196, base = `http://127.0.0.1:${port}/airc`;
  const srv = spawn('node', ['src/server.mjs'], { env: { ...fixtureEnv(), PORT: port, HOST: '127.0.0.1',
    BASE_URL: base, DATA_DIR: root, MEDIA_DIR: path.join(root, 'media'), PEPPER: 'test-pepper',
    SESSION_SECRET: 'test-session', ADMIN_HANDLE: 'fred', ADMIN_NAME: 'Fred',
    ADMIN_PASSWORD: 'test-admin-password', ADMIN_MFA_GRACE_MS: '60000',
    SECURITY_ALERT_COALESCE_MS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  srv.stdout.on('data', d => { out += d; }); srv.stderr.on('data', d => { out += d; });
  t.after(() => closeFixture(srv, root));
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/health')).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  const form = async (url, fields, cookie) => {
    const r = await fetch(url, { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) },
      body: new URLSearchParams(fields).toString() });
    return { status: r.status, location: r.headers.get('location'),
      cookie: r.headers.get('set-cookie')?.split(';')[0], text: await r.text() };
  };
  const postJson = async (url, body, cookie) => {
    const r = await fetch(url, { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body ?? {}) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json };
  };
  const get = async (url, cookie) => {
    const r = await fetch(url, { redirect: 'manual', headers: cookie ? { cookie } : {} });
    return { status: r.status, location: r.headers.get('location'), text: await r.text() };
  };
  const login = (handle, password, totp = '') => form(base + '/login', { handle, password, totp });
  const codesFrom = html => html.match(/[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/g) || [];
  const secret = b32encode(Buffer.alloc(20, 7));
  const secret2 = b32encode(Buffer.alloc(20, 9));

  // fred: inside grace, login lands on enrollment, other pages still work
  let fred = await login('fred', 'test-admin-password');
  assert.equal(fred.status, 302, out);
  assert.equal(fred.location, '/airc/totp', 'grace login lands on enrollment');
  assert.equal((await get(base + '/overview', fred.cookie)).status, 200, 'grace is not restricted');
  let me = await (await fetch(base + '/api/me', { headers: { cookie: fred.cookie } })).json();
  assert.equal(me.mfa.required, true);
  assert.equal(me.mfa.enrolled, false);
  assert.ok(me.mfa.grace_until, 'grace deadline recorded');

  // create alice (human admin) + bob (human member) while fred is in grace
  for (const [handle, admin] of [['alice', true], ['bob', false]])
    assert.equal((await postJson(base + '/api/admin/members',
      { handle, display_name: handle, type: 'human', password: handle + '-password-123', admin },
      fred.cookie)).status, 201);

  // grace expires (DB time travel): fred's session becomes restricted
  {
    const db = new DatabaseSync(path.join(root, 'airc.sqlite'));
    db.prepare("UPDATE members SET mfa_grace_until=? WHERE handle='fred'").run(Date.now() - 1000);
    db.close();
  }
  let r = await get(base + '/overview', fred.cookie);
  assert.equal(r.status, 302);
  assert.equal(r.location, '/airc/totp', 'restricted session redirected to enrollment');
  r = await postJson(base + '/api/admin/invites', { note: 'x' }, fred.cookie);
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'mfa_enrollment_required');
  assert.equal((await get(base + '/totp', fred.cookie)).status, 200, 'enrollment page reachable');

  // enroll fred: recovery codes shown once, stored hashed
  r = await form(base + '/totp', { secret, totp: totpCode(secret) }, fred.cookie);
  assert.equal(r.status, 200, r.text);
  const fredCodes = codesFrom(r.text);
  assert.equal(fredCodes.length, 10, '10 recovery codes issued');
  {
    const db = new DatabaseSync(path.join(root, 'airc.sqlite'), { readOnly: true });
    const rows = db.prepare('SELECT code_hash FROM mfa_recovery_codes').all();
    db.close();
    assert.equal(rows.length, 10);
    for (const code of fredCodes)
      assert.ok(!rows.some(row => row.code_hash.includes(normalizeRecoveryCode(code))), 'codes hashed at rest');
  }
  // session revoked by TOTP change; login now needs the second factor
  assert.equal((await login('fred', 'test-admin-password')).status, 401, 'password alone insufficient');
  fred = await login('fred', 'test-admin-password', totpCode(secret));
  assert.equal(fred.status, 302);
  assert.notEqual(fred.location, '/airc/totp');
  assert.equal((await get(base + '/overview', fred.cookie)).status, 200, 'enrolled admin unrestricted');

  // operator/admin cannot disable or replace alice's MFA (she enrolls first)
  let alice = await login('alice', 'alice-password-123');
  assert.equal(alice.location, '/airc/totp');
  r = await form(base + '/totp', { secret: secret2, totp: totpCode(secret2) }, alice.cookie);
  assert.equal(r.status, 200);
  const aliceCodes = codesFrom(r.text);
  assert.equal(aliceCodes.length, 10);
  for (const action of ['disable', 'replace', 'reset']) {
    r = await postJson(base + `/api/admin/members/alice/mfa/${action}`, {}, fred.cookie);
    assert.equal(r.status, 403, action);
    assert.match(r.json.error, /cannot disable or replace/);
  }
  alice = await login('alice', 'alice-password-123', totpCode(secret2));
  assert.equal(alice.status, 302, 'alice MFA untouched by operator attempts');
  // human admin cannot disable her own MFA either
  r = await form(base + '/totp/disable', { totp: totpCode(secret2) }, alice.cookie);
  assert.equal(r.status, 403);
  assert.match(r.text, /cannot be disabled/);

  // recovery code login: single-use, forces re-enrollment, old codes replaced
  const recovery = aliceCodes[0];
  alice = await login('alice', 'alice-password-123', recovery);
  assert.equal(alice.status, 302, 'recovery code accepted');
  assert.equal(alice.location, '/airc/totp', 'recovery login forces re-enrollment');
  r = await get(base + '/overview', alice.cookie);
  assert.equal(r.location, '/airc/totp', 'restricted until re-enrolled');
  const secret3 = b32encode(Buffer.alloc(20, 11));
  r = await form(base + '/totp', { secret: secret3, totp: totpCode(secret3) }, alice.cookie);
  assert.equal(r.status, 200, r.text);
  const aliceCodes2 = codesFrom(r.text);
  assert.equal(aliceCodes2.length, 10);
  assert.ok(!aliceCodes2.includes(recovery));
  assert.equal((await login('alice', 'alice-password-123', recovery)).status, 401, 'recovery code single-use');
  assert.equal((await login('alice', 'alice-password-123', aliceCodes[1])).status, 401,
    'remaining old codes invalidated by re-enrollment');
  alice = await login('alice', 'alice-password-123', totpCode(secret3));
  assert.equal(alice.status, 302, 'new authenticator works');

  // replace requires current proof; wrong proof denied, right proof rotates
  const secret4 = b32encode(Buffer.alloc(20, 13));
  r = await form(base + '/totp/replace',
    { secret: secret4, proof: '000000', totp: totpCode(secret4) }, alice.cookie);
  assert.equal(r.status, 403, 'replace without proof denied');
  r = await form(base + '/totp/replace',
    { secret: secret4, proof: totpCode(secret3), totp: totpCode(secret4) }, alice.cookie);
  assert.equal(r.status, 200, r.text);
  assert.equal(codesFrom(r.text).length, 10, 'replacement issues fresh recovery codes');
  assert.equal((await login('alice', 'alice-password-123', totpCode(secret3))).status, 401, 'old secret dead');
  alice = await login('alice', 'alice-password-123', totpCode(secret4));
  assert.equal(alice.status, 302);

  // regenerate recovery codes requires current code
  r = await form(base + '/totp/recovery-codes', { totp: '000000' }, alice.cookie);
  assert.equal(r.status, 403);
  r = await form(base + '/totp/recovery-codes', { totp: totpCode(secret4) }, alice.cookie);
  assert.equal(r.status, 200);
  assert.equal(codesFrom(r.text).length, 10);

  // non-admin human: enroll + disable still allowed
  let bob = await login('bob', 'bob-password-123');
  assert.notEqual(bob.location, '/airc/totp', 'non-admin not forced to enroll');
  r = await form(base + '/totp', { secret, totp: totpCode(secret) }, bob.cookie);
  assert.equal(r.status, 200);
  bob = await login('bob', 'bob-password-123', totpCode(secret));
  assert.equal(bob.status, 302);
  r = await form(base + '/totp/disable', { totp: totpCode(secret) }, bob.cookie);
  assert.equal(r.status, 200, 'non-admin may disable own TOTP');
  bob = await login('bob', 'bob-password-123');
  assert.equal(bob.status, 302);

  // audit trail, no recovery codes in audit/log
  const db = new DatabaseSync(path.join(root, 'airc.sqlite'), { readOnly: true });
  const actions = db.prepare('SELECT action FROM audit').all().map(x => x.action);
  const blob = JSON.stringify(db.prepare('SELECT actor,action,detail,target,metadata FROM audit').all());
  db.close();
  for (const action of ['mfa.grace.started', 'totp.enabled', 'mfa.recovery_code.used',
    'mfa.operator_change.denied', 'mfa.disable.denied', 'mfa.replaced'])
    assert.ok(actions.includes(action), action + ' audited');
  for (const code of [...fredCodes, ...aliceCodes, ...aliceCodes2]) {
    assert.ok(!blob.includes(code), 'recovery code absent from audit');
    assert.ok(!out.includes(code), 'recovery code absent from server log');
  }
});
