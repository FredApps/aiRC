import { fixtureEnv } from './fixture-env.mjs';
import { closeFixture } from './close-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { hashPassword, verifyPassword, verifyPasswordMigration, passwordError } from '../src/util.mjs';

test('password policy: unicode, length counted in code points, format refusals', () => {
  assert.equal(passwordError('åäöéèê-123456'), null, 'non-ASCII accepted');
  assert.equal(passwordError('🔐'.repeat(12)), null, '12 emoji accepted');
  assert.match(passwordError('🔐'.repeat(11)), /too short.*11/, '11 emoji refused, not 22 units');
  assert.match(passwordError('short'), /too short/);
  assert.match(passwordError('x'.repeat(257)), /too long/);
  assert.equal(passwordError('x'.repeat(256)), null);
  assert.match(passwordError(123456789012), /valid text/, 'non-string refused');
  assert.match(passwordError('valid-password\0x'), /null/, 'NUL refused');
  assert.match(passwordError('valid-password\uD800'), /valid text/, 'lone surrogate refused');
  assert.equal(passwordError('  spaces kept  '), null, 'spaces are part of the password');
});

test('password hashing: NFC equivalence, case and spacing significant', () => {
  const composed = 'café-åäö-123456';          // é precomposed
  const decomposed = 'cafe\u0301-a\u030aa\u0308o\u0308-123456'; // combining marks
  const hash = hashPassword(composed);
  assert.ok(verifyPassword(composed, hash));
  assert.ok(verifyPassword(decomposed, hash), 'same visible password from another device verifies');
  assert.ok(!verifyPassword('Café-åäö-123456', hash), 'case is significant');
  assert.ok(!verifyPassword(composed + ' ', hash), 'trailing space is significant');
  assert.ok(!verifyPassword(composed, 'garbage'), 'malformed stored hash refused, not thrown');
  assert.ok(!verifyPassword(42, hash), 'non-string candidate refused');
});

test('legacy passwords keep working and migrate on login', () => {
  // Pre-policy stored hashes: raw scrypt of the exact submitted string.
  const legacyHash = pw => { const salt = 'legacy-salt';
    return `scrypt:${salt}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`; };
  for (const pw of ['short', 'x'.repeat(300), 'valid-password\0x',
      'cafe\u0301-a\u030aa\u0308o\u0308-123456']) {
    const check = verifyPasswordMigration(pw, legacyHash(pw));
    assert.ok(check.ok, 'legacy form verifies: ' + JSON.stringify(pw.slice(0, 20)));
    if (check.migratedHash)
      assert.ok(verifyPassword(pw.normalize('NFC'), check.migratedHash),
        'migrated hash verifies the canonical form');
  }
  const shortCanonical = verifyPasswordMigration('short', legacyHash('short'));
  assert.ok(shortCanonical.ok && !shortCanonical.migratedHash,
    'canonical legacy match is stable, no rehash churn on repeat logins');
  const decomposed = 'cafe\u0301-a\u030aa\u0308o\u0308-123456';
  const migrated = verifyPasswordMigration(decomposed, legacyHash(decomposed)).migratedHash;
  assert.ok(migrated && !verifyPasswordMigration(decomposed, migrated).migratedHash,
    'raw-fallback migration happens once, then the hash is stable');
  const modern = verifyPasswordMigration('café-åäö-123456', hashPassword('café-åäö-123456'));
  assert.ok(modern.ok && !modern.migratedHash, 'modern password needs no migration');
  assert.ok(!verifyPasswordMigration('wrong-password', legacyHash('short')).ok);
});

test('creation, change and login enforce the same policy', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-pw-'));
  const port = 3198, base = `http://127.0.0.1:${port}/airc`;
  const srv = spawn('node', ['src/server.mjs'], { env: { ...fixtureEnv(), PORT: port, HOST: '127.0.0.1',
    BASE_URL: base, DATA_DIR: root, MEDIA_DIR: path.join(root, 'media'), PEPPER: 'test-pepper',
    SESSION_SECRET: 'test-session-secret', ADMIN_HANDLE: 'fred', ADMIN_PASSWORD: 'test-admin-password' },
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
  const fred = await login(' FRED ', 'test-admin-password');
  assert.equal(fred.status, 302, 'login handle casing/space normalised: ' + out);

  let r = await postJson(base + '/api/admin/members',
    { handle: 'shorty', display_name: 'Shorty', type: 'human', password: 'short' }, fred.cookie);
  assert.equal(r.status, 400, 'admin creation refuses short password: ' + r.text);
  r = await postJson(base + '/api/admin/members',
    { handle: 'longy', display_name: 'Longy', type: 'human', password: 'x'.repeat(257) }, fred.cookie);
  assert.equal(r.status, 400, 'admin creation refuses over-long password: ' + r.text);
  r = await postJson(base + '/api/admin/members',
    { handle: 'zero', display_name: 'Zero', type: 'human', password: 0 }, fred.cookie);
  assert.equal(r.status, 400, 'invalid optional non-string password refused, not treated as absent: ' + r.text);
  r = await postJson(base + '/api/admin/members',
    { handle: 'nopass', display_name: 'NoPass', type: 'human' }, fred.cookie);
  assert.equal(r.status, 201, 'intentional no-password admin workflow preserved: ' + r.text);
  r = await postJson(base + '/api/admin/members',
    { handle: 'unicode', display_name: 'Unicode', type: 'human', password: 'café-åäö-123456' }, fred.cookie);
  assert.equal(r.status, 201, 'admin creation accepts non-ASCII password: ' + r.text);

  const uni = await login('unicode', 'cafe\u0301-a\u030aa\u0308o\u0308-123456');
  assert.equal(uni.status, 302, 'decomposed form of the same password logs in');
  assert.equal((await login('unicode', 'café-åäö-123457')).status, 401, 'wrong password refused');

  r = await postJson(base + '/api/me/password',
    { current: 'café-åäö-123456', next: '🔐'.repeat(11) }, uni.cookie);
  assert.equal(r.status, 400, 'change refuses 11 code points: ' + r.text);
  r = await postJson(base + '/api/me/password',
    { current: 'café-åäö-123456', next: '🔐'.repeat(12) + '-åäö' }, uni.cookie);
  assert.equal(r.status, 200, 'change accepts emoji + non-ASCII: ' + r.text);
  assert.equal((await login('unicode', '🔐'.repeat(12) + '-åäö')).status, 302, 'new password logs in');
  assert.equal((await login('unicode', 'café-åäö-123456')).status, 401, 'old password dead');

  // Route-level legacy migration: seed a pre-policy raw hash of the
  // decomposed form, log in, and prove the persisted hash migrates once
  // and is stable on repeat, with failure audits preserved.
  const db = new DatabaseSync(path.join(root, 'airc.sqlite'));
  const decomposed = 'cafe\u0301-a\u030aa\u0308o\u0308-123456';
  const legacy = `scrypt:legacy-salt:${crypto.scryptSync(decomposed, 'legacy-salt', 64).toString('hex')}`;
  db.prepare("UPDATE members SET password_hash=? WHERE handle='unicode'").run(legacy);
  assert.equal((await login('unicode', decomposed)).status, 302, 'legacy route login succeeds');
  const migrated = db.prepare("SELECT password_hash h FROM members WHERE handle='unicode'").get().h;
  assert.notEqual(migrated, legacy, 'migration persisted');
  assert.equal((await login('unicode', 'café-åäö-123456')).status, 302, 'canonical form logs in after migration');
  assert.equal(db.prepare("SELECT password_hash h FROM members WHERE handle='unicode'").get().h, migrated,
    'repeat login leaves migrated hash stable');
  const failAudits = db.prepare("SELECT COUNT(*) n FROM audit WHERE action='auth.login.failed'").get().n;
  assert.equal((await login('unicode', 'wrong-password-123')).status, 401);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM audit WHERE action='auth.login.failed'").get().n,
    failAudits + 1, 'this attempt adds exactly one failure audit');
  const sessions = db.prepare('SELECT COUNT(*) n FROM web_sessions').get().n;
  assert.equal((await login('unicode', decomposed)).status, 302);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM web_sessions').get().n, sessions + 1,
    'this attempt adds exactly one session row');

  // Forced rollback: session insertion fails inside the transaction, so
  // the legacy migration must roll back with it and no session is issued.
  db.prepare("UPDATE members SET password_hash=? WHERE handle='unicode'").run(legacy);
  db.exec(`CREATE TRIGGER fail_session BEFORE INSERT ON web_sessions
    BEGIN SELECT RAISE(ABORT, 'forced'); END`);
  const before = db.prepare('SELECT COUNT(*) n FROM web_sessions').get().n;
  assert.notEqual((await login('unicode', decomposed)).status, 302, 'forced failure issues no session');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM web_sessions').get().n, before, 'no session row landed');
  assert.equal(db.prepare("SELECT password_hash h FROM members WHERE handle='unicode'").get().h, legacy,
    'migration rolled back with the failed session insert');
  db.exec('DROP TRIGGER fail_session');
  assert.equal((await login('unicode', decomposed)).status, 302, 'login recovers after rollback');
  db.close();
});
