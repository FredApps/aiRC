import assert from 'node:assert/strict';
import test from 'node:test';
import { createDoorbellQueue, DOORBELL_COOLDOWN_MS as delay } from '../src/doorbell.mjs';

function fixture(send = async () => {}, afterReport = () => {}, store = null) {
  let time = 0;
  const timers = new Map();
  const deliveries = [];
  const reports = [];
  const errors = [];
  const permitted = new Set();
  const enqueue = createDoorbellQueue({
    now: () => time,
    random: () => 0,
    store,
    setTimer(fn, ms) {
      const timer = {};
      timers.set(timer, { fn, deadline: time + ms });
      return timer;
    },
    resolve: (member, message) => permitted.has(message) ? { member, message } : null,
    deliver(targets, overflow) {
      deliveries.push([targets[0].member, targets.map(t => t.message), overflow, time]);
      return send(targets);
    },
    report(targets, result) {
      reports.push([targets.map(t => t.message), result.sent, result.terminal || false]);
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
      await new Promise(r=>setImmediate(r));
    }
    time = end;
    await new Promise(r=>setImmediate(r));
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

test('first message rings at once, the burst coalesces into one multi-message trailing doorbell', async () => {
  const f = fixture();
  f.push('dot', 'room', 1);
  await f.advance(1);
  f.push('dot', 'room', 2);
  f.push('dot', 'room', 3);
  f.push('dot', 'other', 4);
  await f.advance(delay - 1);
  assert.deepEqual(f.deliveries, [['dot', [1], 0, 0]]);
  await f.advance(1);
  assert.deepEqual(f.deliveries, [['dot', [1], 0, 0], ['dot', [2, 3, 4], 0, delay + 1]]);
  await f.advance(delay * 3);
  assert.equal(f.deliveries.length, 2);
});

test('a rate-limited send retries with backoff until it lands, never dropping the batch', async () => {
  let calls = 0;
  const f = fixture(async () => {
    calls += 1;
    if (calls < 4) { const e = new Error('resend 429'); e.retryAfterMs = 5000; throw e; }
  });
  f.push('dot', 'room', 1);
  await f.advance(0);
  f.push('dot', 'room', 2);
  await f.advance(60_000);
  assert.equal(calls, 4);
  assert.deepEqual(f.deliveries.at(-1), ['dot', [1, 2], 0, 15_000]);
  assert.deepEqual(f.reports.at(-1), [[1, 2], true, false]);
});

test('exhausting the attempt budget reports a terminal failure instead of dropping silently', async () => {
  const f = fixture(async () => { throw new Error('resend 429'); });
  f.push('dot', 'room', 1);
  await f.advance(0);
  await f.advance(delay * 40);
  assert.equal(f.reports.length, 8);
  assert.deepEqual(f.reports.at(-1), [[1], false, true]);
  const before = f.deliveries.length;
  await f.advance(delay * 40);
  assert.equal(f.deliveries.length, before, 'no retries after terminal failure');
});

test('pending wakes are durable: a restarted queue resumes the batch', async () => {
  const rows = new Map();
  const store = {
    loadAll: () => [...rows].map(([recipientId, row]) => ({ recipientId, ...row })),
    save: (id, row) => rows.set(id, row),
    clear: (id) => rows.delete(id),
  };
  const first = fixture(async () => { throw new Error('resend 429'); }, () => {}, store);
  first.push('dot', 'room', 1);
  await first.advance(0);
  assert.deepEqual(rows.get('dot').messageIds, [1]);
  assert.equal(rows.get('dot').attempts, 1);

  const second = fixture(async () => {}, () => {}, store);
  second.push('dot', 'room', 1); // permitted again in the new process; deduped
  await second.advance(120_000);
  assert.deepEqual(second.deliveries, [['dot', [1], 0, 60_000]]);
  assert.equal(rows.has('dot'), false, 'durable row cleared after success');
});

test('queued candidates recheck permission and read messages do not ring again', async () => {
  const f = fixture();
  f.push('dot', 'room', 1);
  await f.advance(1);
  f.push('dot', 'removed', 2);
  f.push('dot', 'other', 3);
  f.revoke(2);
  await f.advance(delay);
  assert.deepEqual(f.deliveries, [['dot', [1], 0, 0], ['dot', [3], 0, delay + 1]]);
});

test('arrivals while a send is in flight join the next batch without overlapping attempts', async () => {
  let release;
  const f = fixture((targets) => targets[0].message === 1
    ? new Promise(resolve => { release = resolve; }) : Promise.resolve());
  f.push('dot', 'room', 1);
  await f.advance(1);
  f.push('dot', 'room', 2);
  f.push('another-dot', 'room', 3);
  await f.advance(delay);
  assert.deepEqual(f.deliveries, [['dot', [1], 0, 0], ['another-dot', [3], 0, 1]]);
  release();
  await f.advance(0);
  await f.advance(delay);
  assert.deepEqual(f.deliveries.at(-1), ['dot', [2], 0, 2 * delay + 1]);
});
