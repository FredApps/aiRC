import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { publishMessageWithAttachments } from '../src/message-attachments.mjs';
import { createScheduledDelivery, persistScheduledMessage, refuseScheduledDelivery, listScheduledMessages, cancelScheduledMessage } from '../src/scheduled.mjs';

function fixture(send) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE scheduled(id TEXT PRIMARY KEY, sender_id TEXT DEFAULT 'alice', conversation_id TEXT DEFAULT 'board',
    body TEXT DEFAULT 'message', send_at INTEGER, sent INTEGER DEFAULT 0,
    failed_at INTEGER, failure_reason TEXT, next_attempt_at INTEGER, cancelled_at INTEGER);
    CREATE TABLE messages(id INTEGER PRIMARY KEY, schedule_id TEXT);
    INSERT INTO scheduled (id,send_at) VALUES ('hello',1000);`);
  const now = { at: 1000 };
  const write = () => db.prepare('INSERT INTO messages (schedule_id) VALUES (?)').run('hello').lastInsertRowid;
  const tick = createScheduledDelivery({ db, now: () => now.at, send: row => send(row, db, write) });
  const state = () => ({ ...db.prepare('SELECT sent, failed_at, failure_reason, next_attempt_at FROM scheduled WHERE id=?').get('hello') });
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM messages').get().n;
  return { db, now, tick, state, count };
}

test('scheduled delivery commits one message and one acknowledgement', async () => {
  const f = fixture(({ id }, db, write) => persistScheduledMessage(db, id, write));
  await f.tick();
  await f.tick();
  assert.equal(f.state().sent, 1);
  assert.equal(f.count(), 1);
  assert.equal(persistScheduledMessage(f.db, 'hello', () => assert.fail('duplicate callback')), null);
});

test('failed storage rolls back both rows, then retries after a delay', async () => {
  let first = true;
  const f = fixture(({ id }, db, write) => persistScheduledMessage(db, id, () => {
    const result = write();
    if (first) { first = false; throw new Error('simulated local write failure'); }
    return result;
  }));
  await f.tick();
  assert.deepEqual(f.state(), { sent: 0, failed_at: null, failure_reason: 'temporary_failure', next_attempt_at: 61_000 });
  assert.equal(f.count(), 0);
  f.now.at += 59_999;
  await f.tick();
  assert.equal(f.count(), 0);
  f.now.at++;
  await f.tick();
  assert.deepEqual(f.state(), { sent: 1, failed_at: null, failure_reason: null, next_attempt_at: null });
  assert.equal(f.count(), 1);
});

test('terminal refusal stays unsent and is visible without retrying', async () => {
  let attempts = 0;
  const f = fixture(() => { attempts++; refuseScheduledDelivery('not_authorized'); });
  await f.tick();
  f.now.at += 300_000;
  await f.tick();
  assert.deepEqual(f.state(), { sent: 0, failed_at: 1_000, failure_reason: 'not_authorized', next_attempt_at: null });
  assert.equal(attempts, 1);
  assert.equal(f.count(), 0);
});

test('overlapping ticks do not reattempt an in-flight scheduled message', async () => {
  let attempts = 0;
  let unblock;
  const wait = new Promise(resolve => { unblock = resolve; });
  const f = fixture(async ({ id }, db, write) => {
    attempts++;
    await wait;
    persistScheduledMessage(db, id, write);
  });
  const inflight = f.tick();
  await f.tick();
  assert.equal(attempts, 1);
  unblock();
  await inflight;
  assert.equal(f.count(), 1);
});

test('pending lists the next due item beyond 50 later entries and paginates equal times', () => {
  const f = fixture(() => assert.fail('no delivery'));
  const insert = f.db.prepare('INSERT INTO scheduled(id,sender_id,send_at,sent) VALUES(?,?,?,?)');
  insert.run('due-tie', 'alice', 1000, 0);
  insert.run('foreign', 'bob', 1000, 0);
  insert.run('sent', 'alice', 500, 1);
  for (let i = 0; i < 51; i++) insert.run('later-' + i, 'alice', 2000 + i, 0);
  const first = listScheduledMessages(f.db, 'alice', { status: 'pending', limit: 1 });
  assert.deepEqual(first.scheduled.map(r => r.id), ['due-tie']);
  const second = listScheduledMessages(f.db, 'alice', { status: 'pending', limit: 1, cursor: first.next_cursor });
  assert.deepEqual(second.scheduled.map(r => r.id), ['hello']);
  assert.throws(() => listScheduledMessages(f.db, 'alice', { status: 'history', cursor: first.next_cursor }), { status: 400 });
  const history = listScheduledMessages(f.db, 'alice', { status: 'history' });
  assert.deepEqual(history.scheduled.map(r => r.id), ['sent']);
  const rest = listScheduledMessages(f.db, 'alice', { status: 'pending', limit: 100, cursor: second.next_cursor });
  assert.equal(rest.scheduled.length, 51);
  assert.equal(rest.next_cursor, null);
});

test('cancellation is owned, idempotent and defeats a pending persist', async () => {
  const f = fixture(() => assert.fail('cancelled row must not be attempted'));
  const staleId = 'hello';
  assert.throws(() => cancelScheduledMessage(f.db, 'bob', staleId, 900), { status: 404 });
  const first = cancelScheduledMessage(f.db, 'alice', staleId, 900);
  assert.deepEqual(cancelScheduledMessage(f.db, 'alice', staleId, 905), first);
  assert.equal(persistScheduledMessage(f.db, staleId, () => assert.fail('no write')), null);
  await f.tick();
  assert.equal(f.count(), 0);
  assert.equal(listScheduledMessages(f.db, 'alice', { status: 'history' }).scheduled[0].cancelled_at, 900);
});

test('cancelling while delivery is awaiting work prevents a later retry or commit', async () => {
  let unblock;
  const wait = new Promise(resolve => { unblock = resolve; });
  const f = fixture(async ({ id }, db, write) => {
    await wait;
    assert.equal(persistScheduledMessage(db, id, write), null);
    throw new Error('simulated late worker error');
  });
  const inFlight = f.tick();
  cancelScheduledMessage(f.db, 'alice', 'hello', 1000);
  unblock();
  await inFlight;
  assert.equal(f.count(), 0);
  assert.equal(f.state().next_attempt_at, null);
  assert.equal(f.state().failure_reason, null);
});

test('delivery that commits first cannot be cancelled', async () => {
  const f = fixture(({ id }, db, write) => persistScheduledMessage(db, id, write));
  await f.tick();
  assert.throws(() => cancelScheduledMessage(f.db, 'alice', 'hello', 1001), { status: 409, message: 'scheduled message was already sent' });
  assert.equal(f.count(), 1);
});

async function publishScheduled(db, id, write) {
  return publishMessageWithAttachments(db, [], () => assert.fail('scheduled delivery has no attachments'),
    () => ({ mid: write(), deduplicated: false }), id);
}

test('a cancellation after selection stops the real publication transaction', async () => {
  let startPublish, finishSelection;
  const selected = new Promise(resolve => { finishSelection = resolve; });
  const released = new Promise(resolve => { startPublish = resolve; });
  const f = fixture(async ({ id }, db, write) => {
    finishSelection();
    await released;
    assert.deepEqual(await publishScheduled(db, id, write), { deduplicated: true, duplicate: null });
  });
  const delivery = f.tick();
  await selected;
  cancelScheduledMessage(f.db, 'alice', 'hello', 1000);
  startPublish();
  await delivery;
  await f.tick();
  assert.equal(f.count(), 0);
  assert.equal(f.state().sent, 0);
  assert.equal(f.state().next_attempt_at, null);
  assert.equal(listScheduledMessages(f.db, 'alice', { status: 'history' }).scheduled[0].cancelled_at, 1000);
});

test('the real publication transaction wins before cancellation and rejects a stale retry', async () => {
  const f = fixture(({ id }, db, write) => publishScheduled(db, id, write));
  await f.tick();
  assert.throws(() => cancelScheduledMessage(f.db, 'alice', 'hello', 1001),
    { status: 409, message: 'scheduled message was already sent' });
  const retried = await publishScheduled(f.db, 'hello', () => assert.fail('stale retry attempted a second write'));
  assert.equal(retried.deduplicated, true);
  assert.equal(f.state().sent, 1);
  assert.equal(f.count(), 1);
  assert.equal(listScheduledMessages(f.db, 'alice', { status: 'history' }).scheduled[0].cancelled_at, null);
});
