// Combined migration fixture for per-member conversation state (#97) on a database
// written before that change: old role and grant rows are present. The new code must
// leave those sentinel rows untouched, give every conversation the blank per-member
// defaults with no backfill, keep the unread-total rule, and survive two reopens.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, checkDbIntegrity } from '../src/db.mjs';
import { createConversationState } from '../src/conversation-state.mjs';

// Pre-#97 schema: openDb's tables without member_conversation_state (the only DDL
// #97 adds), plus legacy role and grant rows written directly.
function preConversationStateDb(root) {
  let db = openDb(root, root);
  db.exec('DROP INDEX IF EXISTS idx_mcs_conversation');
  db.exec('DROP TABLE member_conversation_state');
  db.exec(`
    INSERT INTO members(id,handle,display_name,type,role,created_at) VALUES
      ('mem_alice','alice','Alice','human','operator',1),
      ('mem_bob','bob','Bob','human','member',1);
    INSERT INTO conversations(id,kind,name,created_at) VALUES ('board','board','Board',1), ('dm_ab','dm','DM',1);
    INSERT INTO conversation_members(conversation_id,member_id,role) VALUES
      ('board','mem_alice','member'), ('board','mem_bob','member'),
      ('dm_ab','mem_alice','member'), ('dm_ab','mem_bob','member');
    INSERT INTO connections(id,member_id,owner_id,client_id,client_name,kind,scopes,revoked,created_at)
      VALUES ('conn_sentinel','mem_bob','mem_alice','cid_1','Legacy client','oauth','airc:read airc:reply',0,1);
    INSERT INTO connection_grants(connection_id,conversation_id,can_read,can_reply) VALUES ('conn_sentinel','board',1,1);
    INSERT INTO messages(conversation_id,sender_id,body,created_at) VALUES
      ('board','mem_bob','one',2), ('board','mem_bob','two',3), ('board','mem_bob','three',4),
      ('dm_ab','mem_bob','hi',5), ('dm_ab','mem_bob','there',6);
  `);
  return db;
}

// Every row the old schema wrote for roles and grants; the new code must not change them.
function sentinels(db) {
  return JSON.stringify({
    members: db.prepare('SELECT id, role, status FROM members ORDER BY id').all(),
    conversation_members: db.prepare('SELECT conversation_id, member_id, role FROM conversation_members ORDER BY conversation_id, member_id').all(),
    connections: db.prepare('SELECT id, member_id, owner_id, scopes, revoked FROM connections ORDER BY id').all(),
    connection_grants: db.prepare('SELECT connection_id, conversation_id, can_read, can_reply FROM connection_grants ORDER BY connection_id').all(),
  });
}

function stateModule(db) {
  const memberById = id => db.prepare('SELECT * FROM members WHERE id=?').get(id) || null;
  const isParticipant = (memberId, cid) => !!db.prepare('SELECT 1 FROM conversation_members WHERE member_id=? AND conversation_id=?').get(memberId, cid);
  return createConversationState({ db, now: () => 1000, memberById, isParticipant,
    canAccess: (auth, cid) => isParticipant(auth.member.id, cid), areFriends: () => true });
}

test('pre-#97 database: sentinel rows survive, per-conversation defaults hold, reopen twice', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-cs-migrate-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  let db = preConversationStateDb(root);
  const before = sentinels(db);
  db.close();

  db = openDb(root, root); // first open with the new code
  assert.equal(sentinels(db), before, 'role and grant sentinel rows unchanged by the new schema');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM member_conversation_state').get().n, 0, 'no backfill: defaults come from blank rows');
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='member_conversation_state'").get());
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_mcs_conversation'").get());
  assert.deepEqual(checkDbIntegrity(db), { ok: true, integrity: ['ok'], fkViolations: [] });

  const cs = stateModule(db);
  const auth = { member: { id: 'mem_alice' } };
  const view = cs.list(auth, 'all');
  const byId = Object.fromEntries(view.conversations.map(c => [c.conv.id, c.state]));
  const blankFlags = { closed: false, archived: false, muted: false, muted_indefinitely: false, muted_until: null, pinned: false };
  assert.deepEqual(byId.board, { ...blankFlags, unread: 3 }, 'board: blank defaults, own unread count');
  assert.deepEqual(byId.dm_ab, { ...blankFlags, unread: 2 }, 'dm: blank defaults, own unread count');
  assert.equal(view.unread_total, 5, 'unread total counts both open conversations');

  // Unread-total rule: archived and muted rooms keep their own count but leave the total.
  cs.apply(auth, 'board', 'archive');
  let after = cs.list(auth, 'all');
  assert.equal(after.unread_total, 2, 'archived board left out of the total');
  assert.equal(Object.fromEntries(after.conversations.map(c => [c.conv.id, c.state]))['board'].unread, 3, 'archived board keeps its own count');
  cs.apply(auth, 'dm_ab', 'mute', {});
  after = cs.list(auth, 'all');
  assert.equal(after.unread_total, 0, 'archived and muted rooms both leave the total');
  assert.equal(Object.fromEntries(after.conversations.map(c => [c.conv.id, c.state]))['dm_ab'].unread, 2, 'muted dm keeps its own count');
  assert.equal(sentinels(db), before, 'per-member state writes never touch role or grant rows');
  db.close();

  for (let pass = 0; pass < 2; pass++) { // reopen twice: migration is a no-op
    db = openDb(root, root);
    assert.equal(sentinels(db), before, `reopen ${pass + 1}: sentinels intact`);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM member_conversation_state').get().n, 2, `reopen ${pass + 1}: only the two explicit writes remain`);
    const again = stateModule(db).list(auth, 'all');
    assert.equal(again.unread_total, 0, `reopen ${pass + 1}: unread total unchanged`);
    assert.equal(checkDbIntegrity(db).ok, true);
    db.close();
  }
});
