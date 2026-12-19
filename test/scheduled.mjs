import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createScheduledDelivery, persistScheduledMessage, refuseScheduledDelivery } from '../src/scheduled.mjs';

function fixture(send) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE scheduled(id TEXT PRIMARY KEY, send_at INTEGER, sent INTEGER DEFAULT 0,
    failed_at INTEGER, failure_reason TEXT, next_attempt_at INTEGER);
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
