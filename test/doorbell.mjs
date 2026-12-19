import assert from 'node:assert/strict';
import test from 'node:test';
import { createDoorbellQueue, DOORBELL_COOLDOWN_MS as delay } from '../src/doorbell.mjs';

function fixture(send = async () => {}, afterReport = () => {}) {
  let time = 0;
  const timers = new Map();
  const deliveries = [];
  const reports = [];
  const errors = [];
  const permitted = new Set();
  const enqueue = createDoorbellQueue({
    now: () => time,
    setTimer(fn, ms) {
      const timer = {};
      timers.set(timer, { fn, deadline: time + ms });
      return timer;
    },
    resolve: (member, message) => permitted.has(message) ? { member, message } : null,
    deliver(target) {
      deliveries.push([target.member, target.message, time]);
      return send(target);
    },
    report(target, result) {
      reports.push([target.message, result.sent]);
      afterReport();
    },
    onError: (error) => errors.push(error),
  });
  async function advance(ms) {
    const end = time + ms;
    while (true) {
      const next = [...timers].sort((a, b) => a[1].deadline - b[1].deadline)[0];
      if (!next || next[1].deadline > end) break;
      const [handle, { fn, deadline }] = next;
      time = deadline;
      timers.delete(handle);
      fn();
      await Promise.resolve();
    }
    time = end;
    await Promise.resolve();
  }
  return {
    push(member, conversation, message) {
      permitted.add(message);
      enqueue(member, conversation, message);
    },
    revoke(message) { permitted.delete(message); },
    deliveries, reports, errors, advance,
  };
}

test('an ordinary burst produces an immediate and one trailing wake, then goes idle', async () => {
  const f = fixture();
  f.push('dot', 'room', 1);
  await f.advance(1);
  f.push('dot', 'room', 2);
  f.push('dot', 'room', 3);
  await f.advance(delay - 2);
  assert.deepEqual(f.deliveries, [['dot', 1, 0]]);
  await f.advance(1);
  assert.deepEqual(f.deliveries, [['dot', 1, 0], ['dot', 3, delay]]);
  await f.advance(delay * 3);
  assert.equal(f.deliveries.length, 2);
});

test('a failed attempt is retried once at the normal cooldown', async () => {
  const f = fixture(async () => { throw new Error('mock delivery unavailable'); });
  f.push('dot', 'room', 1);
  await f.advance(0);
  await f.advance(delay * 4);
  assert.deepEqual(f.deliveries, [['dot', 1, 0], ['dot', 1, delay]]);
  assert.deepEqual(f.reports, [[1, false], [1, false]]);
});

test('a transient failure can recover and reporting failure does not cause a repeat send', async () => {
  let calls = 0;
  const f = fixture(async () => { if (++calls === 1) throw new Error('mock transient'); },
    () => { if (calls === 2) throw new Error('mock report failure'); });
  f.push('dot', 'room', 1);
  await f.advance(0);
  await f.advance(delay * 4);
  assert.deepEqual(f.reports, [[1, false], [1, true]]);
  assert.equal(calls, 2);
  assert.equal(f.errors.length, 1);
});

test('queued candidates recheck permission and one removed room does not suppress a valid room', async () => {
  const f = fixture();
  f.push('dot', 'room', 1);
  await f.advance(1);
  f.push('dot', 'removed', 2);
  f.push('dot', 'other', 3);
  f.revoke(2);
  await f.advance(delay - 1);
  f.push('dot', 'removed', 4);
  f.revoke(4);
  await f.advance(delay * 2);
  assert.deepEqual(f.deliveries, [['dot', 1, 0], ['dot', 3, delay]]);
});

test('arrivals while a send is in flight are retained without overlapping attempts', async () => {
  let release;
  const f = fixture(({ message }) => message === 1 ? new Promise(resolve => { release = resolve; }) : Promise.resolve());
  f.push('dot', 'room', 1);
  await f.advance(1);
  f.push('dot', 'room', 2);
  f.push('another-dot', 'room', 3);
  await f.advance(delay);
  assert.deepEqual(f.deliveries, [['dot', 1, 0], ['another-dot', 3, 1]]);
  release();
  await f.advance(0);
  assert.deepEqual(f.deliveries, [['dot', 1, 0], ['another-dot', 3, 1], ['dot', 2, delay + 1]]);
});
