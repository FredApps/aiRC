// Operator PR A: legacy API-key identifier repair + DB integrity/FKs/indexes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, checkDbIntegrity } from '../src/db.mjs';

function legacyDb(root) {
  const db = new DatabaseSync(path.join(root, 'airc.sqlite'));
  db.exec(`CREATE TABLE members(id TEXT PRIMARY KEY, handle TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL,
    type TEXT NOT NULL, owner_id TEXT, status TEXT NOT NULL DEFAULT 'active', is_admin INTEGER NOT NULL DEFAULT 0,
    password_hash TEXT, bio TEXT DEFAULT '', driven_by TEXT DEFAULT '', created_at INTEGER NOT NULL);
    CREATE TABLE api_keys(id TEXT PRIMARY KEY, member_id TEXT NOT NULL, key_hash TEXT UNIQUE NOT NULL,
    scopes TEXT NOT NULL, label TEXT DEFAULT '', revoked INTEGER DEFAULT 0, last_used INTEGER, created_at INTEGER NOT NULL);
    INSERT INTO members(id,handle,display_name,type,created_at) VALUES('mem_1','alice','Alice','human',1);
    INSERT INTO api_keys(id,member_id,key_hash,scopes,label,revoked,created_at)
      VALUES(NULL,'mem_1','hash-preserved','airc:read airc:reply','legacy',0,2);
    INSERT INTO api_keys(id,member_id,key_hash,scopes,label,revoked,created_at)
      VALUES('','mem_1','hash-blank','airc:read','blank',0,3);
    INSERT INTO api_keys(id,member_id,key_hash,scopes,label,revoked,created_at)
      VALUES('key_existing','mem_1','hash-existing','airc:read','kept',0,4);`);
  db.close();
}

test('null/blank api-key identifiers are repaired in place, values preserved, idempotent', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-dbi-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  legacyDb(root);
  let db = openDb(root, root);
  const rows = db.prepare('SELECT * FROM api_keys ORDER BY created_at').all();
  assert.equal(rows.length, 3);
  assert.match(rows[0].id, /^key_[0-9a-f]{24}$/);
  assert.match(rows[1].id, /^key_[0-9a-f]{24}$/);
  assert.notEqual(rows[0].id, rows[1].id);
  assert.equal(rows[2].id, 'key_existing');
  // credential values untouched: the same key keeps authenticating by hash
  assert.deepEqual(rows.map(r => [r.key_hash, r.member_id, r.scopes, r.label, r.revoked]),
    [['hash-preserved', 'mem_1', 'airc:read airc:reply', 'legacy', 0],
     ['hash-blank', 'mem_1', 'airc:read', 'blank', 0],
     ['hash-existing', 'mem_1', 'airc:read', 'kept', 0]]);
  assert.equal(db.prepare("SELECT handle FROM members WHERE id='mem_1'").get().handle, 'alice');
  assert.deepEqual(checkDbIntegrity(db), { ok: true, integrity: ['ok'], fkViolations: [] });
  // foreign keys are declared and enforced
  assert.ok(db.prepare('PRAGMA foreign_key_list(api_keys)').all()
    .some(f => f.from === 'member_id' && f.table === 'members'));
  assert.throws(() => db.prepare(
    "INSERT INTO api_keys(id,member_id,key_hash,scopes,created_at) VALUES('key_x','mem_missing','h','airc:read',5)").run(),
    /FOREIGN KEY/);
  assert.throws(() => db.prepare(
    "INSERT INTO api_keys(id,member_id,key_hash,scopes,created_at) VALUES(NULL,'mem_1','h2','airc:read',5)").run(),
    /NOT NULL/);
  for (const idx of ['idx_api_keys_member', 'idx_messages_conversation', 'idx_audit_created',
    'idx_conversation_members_member', 'idx_friendships_from'])
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(idx), idx);
  const ids = rows.map(r => r.id);
  db.close();
  db = openDb(root, root); // second open: migration is a no-op
  assert.deepEqual(db.prepare('SELECT id FROM api_keys ORDER BY created_at').all().map(r => r.id), ids);
  assert.equal(checkDbIntegrity(db).ok, true);
  db.close();
});

test('orphaned rows fail the migration and leave the original database intact', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-dbi-orphan-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  legacyDb(root);
  const raw = new DatabaseSync(path.join(root, 'airc.sqlite'));
  raw.prepare("INSERT INTO api_keys(id,member_id,key_hash,scopes,created_at) VALUES('key_orphan','mem_gone','hash-orphan','airc:read',9)").run();
  raw.close();
  assert.throws(() => openDb(root, root), /FOREIGN KEY|integrity/);
  const after = new DatabaseSync(path.join(root, 'airc.sqlite'), { readOnly: true });
  assert.equal(after.prepare('SELECT COUNT(*) n FROM api_keys').get().n, 4);
  assert.equal(after.prepare("SELECT key_hash FROM api_keys WHERE id='key_orphan'").get().key_hash, 'hash-orphan');
  after.close();
});
