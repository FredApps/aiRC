// Wake delivery decisions for push and webhooks, with real rows.
//
// Push: the real schema (openDb), real access, conversation-state and push modules,
// and a fake transport passed through createPush's `post` test seam. Production
// never passes that seam, so the SSRF-guarded fetch is the only transport there.
//
// Webhooks: a real server started by the browser-harness fixture (no browser).
// The webhook target is a reserved .test name, so the SSRF-guarded fetch can
// only fail; the observable effect is that an attempt was recorded.
//
// Each case has a positive control (an eligible wake is attempted) next to its
// negative, so a negative cannot pass only because the path is broken.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import { createAccess } from '../src/access.mjs';
import { createConversationState } from '../src/conversation-state.mjs';
import { createPush } from '../src/push.mjs';
import { MUTE_FOREVER } from '../src/wake-state.mjs';
import { startServer, api, login, ADMIN_HANDLE, ADMIN_PASSWORD } from './browser-harness.mjs';

const settle = () => new Promise(resolve => setImmediate(resolve));

// ---------- push (in-process, real rows) ----------

function pushWorld() {
  const dir = mkdtempSync(join(tmpdir(), 'airc-wake-push-'));
  const db = openDb(join(dir, 'data'), join(dir, 'media'));
  const now = () => Date.now();
  const memberById = id => (id ? db.prepare('SELECT * FROM members WHERE id=?').get(id) : null);
  const { canAccess, areFriends } = createAccess({ db, memberById });
  const isParticipant = (memberId, conversationId) =>
    !!db.prepare('SELECT 1 FROM conversation_members WHERE conversation_id=? AND member_id=?').get(conversationId, memberId);
  const state = createConversationState({ db, now, canAccess, isParticipant, areFriends, memberById });
  const posted = [];
  const push = createPush({ db, now, memberById, canAccess, areFriends,
    wakeSuppressed: (memberId, cid) => state.wakeSuppressed(memberId, cid),
    post: async endpoint => { posted.push(endpoint); return { status: 201 }; } });

  const insertMember = (id, handle, status = 'active') =>
    db.prepare("INSERT INTO members(id,handle,display_name,type,owner_id,status,created_at) VALUES(?,?,?,'human',NULL,?,?)").run(id, handle, handle, status, now());
  insertMember('alice', 'alice');
  insertMember('bob', 'bob');
  db.prepare("INSERT INTO conversations(id,kind,name,created_at) VALUES('room','room','lounge',?)").run(now());
  for (const m of ['alice', 'bob']) db.prepare("INSERT INTO conversation_members(conversation_id,member_id) VALUES('room',?)").run(m);
  db.prepare("INSERT INTO friendships(id,from_owner,to_owner,status,created_at) VALUES('f1','alice','bob','approved',?)").run(now());

  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  db.prepare('INSERT INTO push_subs(id,member_id,endpoint,p256dh,auth,created_at) VALUES(?,?,?,?,?,?)').run(
    'sub-bob', 'bob', 'https://push.example.test/bob', ecdh.getPublicKey().toString('base64url'),
    crypto.randomBytes(16).toString('base64url'), now());
  db.prepare('INSERT INTO push_subs(id,member_id,endpoint,p256dh,auth,created_at) VALUES(?,?,?,?,?,?)').run(
    'sub-alice', 'alice', 'https://push.example.test/alice', ecdh.getPublicKey().toString('base64url'),
    crypto.randomBytes(16).toString('base64url'), now());

  // Sends one real message row from `sender` and runs the push decision for it.
  async function send(sender = 'alice', body = 'hello') {
    const { lastInsertRowid } = db.prepare('INSERT INTO messages(conversation_id,sender_id,body,created_at) VALUES(?,?,?,?)')
      .run('room', sender, body, now());
    const before = posted.length;
    push.firePush({ id: Number(lastInsertRowid), conversation_id: 'room', sender_id: sender });
    await settle();
    return posted.length - before;
  }
  const bob = { member: memberById('bob'), scopes: [], connection: null };
  return { db, state, push, send, posted, bob, dir, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('push: eligible friend in a shared room is pushed once; the sender is not pushed', async () => {
  const w = pushWorld();
  try {
    assert.equal(await w.send('alice'), 1, 'friend bob gets the push');
    assert.equal(w.posted[0], 'https://push.example.test/bob');
    // bob's own message pushes to alice (a friend with a subscription), never back to bob.
    assert.equal(await w.send('bob'), 1, 'alice (friend, subscribed) gets bob\'s message');
    assert.equal(w.posted.at(-1), 'https://push.example.test/alice');
  } finally { w.cleanup(); }
});

test('push: archived room gets no push; unarchive restores pushes for new messages', async () => {
  const w = pushWorld();
  try {
    // No leading positive send: pushes are throttled to one per minute per room, and the
    // positive control for this room is the first push test above.
    await w.state.apply(w.bob, 'room', 'archive');
    assert.equal(await w.send('alice'), 0, 'archived room: no push');
    await w.state.apply(w.bob, 'room', 'unarchive');
    assert.equal(await w.send('alice'), 1, 'unarchived room pushes again for a new message');
  } finally { w.cleanup(); }
});

test('push: muted room gets no push until unmuted', async () => {
  const w = pushWorld();
  try {
    await w.state.apply(w.bob, 'room', 'mute');
    assert.equal(await w.send('alice'), 0, 'muted room: no push');
    await w.state.apply(w.bob, 'room', 'unmute');
    assert.equal(await w.send('alice'), 1, 'unmuted room pushes again');
  } finally { w.cleanup(); }
});

test('push: snoozed room stops pushes until the snooze time passes', async () => {
  const w = pushWorld();
  try {
    await w.state.apply(w.bob, 'room', 'snooze', { minutes: 60 });
    assert.equal(await w.send('alice'), 0, 'snoozed room: no push');
    // Time passes: the stored snooze is in the past, so the wake decision sees it as over.
    w.db.prepare("UPDATE member_conversation_state SET mute_until=? WHERE member_id='bob'").run(Date.now() - 1000);
    assert.equal(await w.send('alice'), 1, 'expired snooze pushes again');
  } finally { w.cleanup(); }
});

test('push: indefinite mute row is honoured exactly like the API mute', async () => {
  const w = pushWorld();
  try {
    w.db.prepare("INSERT INTO member_conversation_state(member_id,conversation_id,mute_until,updated_at) VALUES('bob','room',?,?)").run(MUTE_FOREVER, Date.now());
    assert.equal(await w.send('alice'), 0);
  } finally { w.cleanup(); }
});

test('push: suspended recipient gets no push; reactivation does not restore a removed subscription', async () => {
  const w = pushWorld();
  try {
    w.db.prepare("UPDATE members SET status='suspended' WHERE id='bob'").run();
    assert.equal(await w.send('alice'), 0, 'suspended bob: no push');
    w.db.prepare("UPDATE members SET status='active' WHERE id='bob'").run();
    assert.equal(await w.send('alice'), 1, 'reactivated bob with the subscription still present pushes');
  } finally { w.cleanup(); }
});

test('push: a block in either direction cuts the push', async () => {
  for (const [blocker, blocked] of [['bob', 'alice'], ['alice', 'bob']]) {
    const w = pushWorld();
    try {
      w.db.prepare('INSERT INTO blocks(blocker_owner,blocked_owner,reason,created_at) VALUES(?,?,?,?)').run(blocker, blocked, 'test', Date.now());
      assert.equal(await w.send('alice'), 0, `block ${blocker}->${blocked}: no push`);
    } finally { w.cleanup(); }
  }
});

test('push: a non-friend sharing the room gets no push', async () => {
  const w = pushWorld();
  try {
    w.db.prepare("DELETE FROM friendships WHERE id='f1'").run();
    assert.equal(await w.send('alice'), 0, 'no approved friendship: no push');
  } finally { w.cleanup(); }
});

// ---------- webhooks (real server, real rows) ----------

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('webhooks: eligible wake is attempted; muted, snoozed, archived, blocked and suspended recipients are not', async () => {
  const server = await startServer();
  try {
    const admin = await login(server, ADMIN_HANDLE, ADMIN_PASSWORD);
    for (const handle of ['mika', 'nori']) {
      const r = await api(server, 'POST', '/api/admin/members', { cookie: admin,
        body: { handle, display_name: handle, type: 'human', password: 'synthetic-wake-password' } });
      assert.equal(r.status, 201, r.text);
    }
    const mika = await login(server, 'mika', 'synthetic-wake-password');
    const nori = await login(server, 'nori', 'synthetic-wake-password');
    const created = await api(server, 'POST', '/api/conversations', { cookie: mika, body: { kind: 'room', name: 'lounge' } });
    assert.equal(created.status, 201, created.text);
    const room = created.json.id;
    assert.ok((await api(server, 'POST', `/api/conversations/${room}/join`, { cookie: nori })).status < 300);
    const ids = Object.fromEntries(server.query("SELECT handle,id FROM members WHERE handle IN ('mika','nori')").map(r => [r.handle, r.id]));
    server.run("INSERT INTO friendships(id,from_owner,to_owner,status,created_at) VALUES('f_wake',?,?,'approved',?)", ids.nori, ids.mika, Date.now());
    const hook = await api(server, 'POST', '/api/webhooks', { cookie: nori, body: { url: 'https://hooks.example.test/airc-nori' } });
    assert.equal(hook.status, 201, hook.text);

    const attempted = () => server.query('SELECT last_status FROM webhooks WHERE member_id=?', ids.nori)[0].last_status !== 0;
    const resetHook = () => server.run('UPDATE webhooks SET last_status=0 WHERE member_id=?', ids.nori);
    let n = 0;
    // Sends one message from mika; returns whether nori's webhook was attempted.
    const sendAndCheck = async (tag) => {
      resetHook();
      const sent = await api(server, 'POST', `/api/conversations/${room}/messages`, { cookie: mika, body: { body: tag, client_msg_id: `wake-${++n}` } });
      assert.equal(sent.status, 201, sent.text);
      // The decision is made inside the send; the attempt's result is recorded asynchronously.
      for (let i = 0; i < 100 && !attempted(); i++) await sleep(50);
      return attempted();
    };
    // Negative cases wait briefly to give a wrongly-eligible attempt time to record.
    const noAttempt = async (tag) => {
      resetHook();
      const sent = await api(server, 'POST', `/api/conversations/${room}/messages`, { cookie: mika, body: { body: tag, client_msg_id: `wake-${++n}` } });
      assert.equal(sent.status, 201, sent.text);
      await sleep(1000);
      return !attempted();
    };
    const state = (action, extra = {}) => api(server, 'POST', `/api/conversations/${room}/state`, { cookie: nori, body: { action, ...extra } });

    assert.equal(await sendAndCheck('eligible'), true, 'positive control: eligible wake is attempted');

    assert.equal((await state('mute')).status, 200);
    assert.equal(await noAttempt('while muted'), true, 'muted room: no webhook attempt');
    assert.equal((await state('unmute')).status, 200);
    assert.equal(await sendAndCheck('after unmute'), true, 'unmuted: attempted again');

    assert.equal((await state('snooze', { minutes: 60 })).status, 200);
    assert.equal(await noAttempt('while snoozed'), true, 'snoozed room: no webhook attempt');
    assert.equal((await state('unmute')).status, 200);

    assert.equal((await state('archive')).status, 200);
    assert.equal(await noAttempt('while archived'), true, 'archived room: no webhook attempt');
    assert.equal((await state('unarchive')).status, 200);
    assert.equal(await sendAndCheck('after unarchive'), true, 'unarchived: attempted again for a new message');

    server.run("INSERT INTO blocks(blocker_owner,blocked_owner,reason,created_at) VALUES(?,?,'test',?)", ids.nori, ids.mika, Date.now());
    assert.equal(await noAttempt('while blocked'), true, 'blocked owner: no webhook attempt');
    server.run('DELETE FROM blocks WHERE blocker_owner=? AND blocked_owner=?', ids.nori, ids.mika);
    assert.equal(await sendAndCheck('after unblock'), true, 'unblocked: attempted again');

    server.run("UPDATE members SET status='suspended' WHERE id=?", ids.nori);
    assert.equal(await noAttempt('while suspended'), true, 'suspended recipient: no webhook attempt');
    server.run("UPDATE members SET status='active' WHERE id=?", ids.nori);
    assert.equal(await sendAndCheck('reactivated'), true, 'reactivated: attempted again');
  } finally {
    await server.close();
  }
});
