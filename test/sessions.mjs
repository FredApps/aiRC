import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.mjs';
import { createAuth } from '../src/auth.mjs';

test('browser session lifetime and per-member revocation', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-session-'));
  const db = openDb(root, root);
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true }); });
  let clock = 0;
  const auth = createAuth({ db, now: () => clock, sessionSecret: 'fixture' });
  db.exec("INSERT INTO members(id,handle,display_name,type,created_at) VALUES('a','a','A','human',0),('b','b','B','human',0)");
  const login = id => ({ headers: { cookie: 'airc_session=' + auth.signSession(id) } });
  const a = login('a'), b = login('b'), other = login('a');
  assert.equal(auth.resolveAuth(a).member.id, 'a');
  auth.revokeSession(a);
  assert.equal(auth.resolveAuth(a), null);
  assert.ok(auth.resolveAuth(other));
  for (const change of ["password_hash='new'", "totp_secret='set'", 'is_admin=1', "status='inactive'"]) {
    const current = login('a');
    db.exec("UPDATE members SET " + change + " WHERE id='a'");
    assert.equal(auth.resolveAuth(current), null);
    assert.equal(auth.resolveAuth(other), null);
    assert.ok(auth.resolveAuth(b));
  }
  assert.equal(auth.resolveAuth({ headers: { cookie: 'airc_session=invalid' } }), null);
  clock += 7 * 864e5;
  assert.equal(auth.resolveAuth(b), null);
});
