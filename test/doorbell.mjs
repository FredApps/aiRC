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

test('in-flight batch stays durable during the provider send (crash resumes it)', async () => {
  const rows = new Map();
  const store = {
    loadAll: () => [...rows].map(([recipientId, row]) => ({ recipientId, ...row })),
    save: (id, row) => rows.set(id, row),
    clear: (id) => rows.delete(id),
  };
  let release;
  const f = fixture(() => new Promise(resolve => { release = resolve; }), () => {}, store);
  f.push('dot', 'room', 1);
  await f.advance(0);
  f.push('dot', 'room', 2);
  assert.deepEqual(rows.get('dot').messageIds, [1, 2],
    'in-flight and newer pending IDs persist together');
  release();
  await f.advance(0);
  assert.deepEqual(rows.get('dot').messageIds, [2]);
});

test('overflow beyond the pending cap still wakes when retained IDs become ineligible', async () => {
  const rows = new Map();
  const store = {
    loadAll: () => [...rows].map(([recipientId, row]) => ({ recipientId, ...row })),
    save: (id, row) => rows.set(id, row),
    clear: (id) => rows.delete(id),
  };
  let time = 0; const timers = new Map(); const deliveries = [];
  const permitted = new Set([1, 2, 3, 4]);
  const enqueue = createDoorbellQueue({
    now: () => time, random: () => 0, store, maxPending: 2,
    setTimer(fn, ms) { const t = {}; timers.set(t, { fn, deadline: time + ms }); return t; },
    resolve: (member, message) => permitted.has(message) ? { member, message } : null,
    deliver: async (targets, overflow) => deliveries.push([targets.map(t => t.message), overflow, time]),
    report: () => {}, onError: (e) => { throw e; },
  });
  enqueue('dot', 'room', 1);
  await new Promise(r => setImmediate(r));
  enqueue('dot', 'room', 2);
  enqueue('dot', 'room', 3);
  enqueue('dot', 'room', 4); // overflow: only the count is retained
  permitted.delete(2); permitted.delete(3); // retained IDs read/revoked; overflow still unread
  time = delay + 1;
  for (const [h, t] of [...timers]) { timers.delete(h); t.fn(); }
  await new Promise(r => setImmediate(r));
  assert.deepEqual(deliveries.at(-1), [[4], 0, delay + 1],
    'retained overflow identity wakes instead of clearing silently');
});

test('a long provider Retry-After is respected as a minimum, never capped below it', async () => {
  let calls = 0;
  const f = fixture(async () => {
    calls += 1;
    if (calls === 1) { const e = new Error('resend 429'); e.retryAfterMs = 2 * 60 * 60_000; throw e; }
  });
  f.push('dot', 'room', 1);
  await f.advance(0);
  await f.advance(31 * 60_000);
  assert.equal(calls, 1, 'no send before the provider-requested delay');
  await f.advance(2 * 60 * 60_000);
  assert.equal(calls, 2);
});

test('terminal failure is dead-lettered durably before it is reported', async () => {
  const rows = new Map();
  const store = {
    loadAll: () => [...rows].map(([recipientId, row]) => ({ recipientId, ...row })),
    save: (id, row) => rows.set(id, row),
    clear: (id) => rows.delete(id),
  };
  let stateAtReport = null;
  const f = fixture(async () => { throw new Error('resend 429'); },
    () => { if (rows.get('dot')?.state === 'terminal') stateAtReport = 'terminal'; }, store);
  f.push('dot', 'room', 1);
  await f.advance(0);
  await f.advance(delay * 40);
  assert.equal(stateAtReport, 'terminal');
  assert.equal(rows.get('dot').state, 'terminal-reported');
  assert.deepEqual(rows.get('dot').messageIds, [1], 'dead letter retains the wake');
});

test('overflow-only wake is suppressed when the recipient no longer applies', async () => {
  let time = 0; const timers = new Map(); const deliveries = [];
  const permitted = new Set([1, 2, 3]);
  const enqueue = createDoorbellQueue({
    now: () => time, random: () => 0, maxPending: 2,
    setTimer(fn, ms) { const t = {}; timers.set(t, { fn, deadline: time + ms }); return t; },
    resolve: (member, message) => permitted.has(message) ? { member, message } : null,
    resolveRecipient: () => null, // suspended / revoked / mentions-mode
    deliver: async (targets, overflow) => deliveries.push([targets.length, overflow]),
    report: () => {}, onError: (e) => { throw e; },
  });
  enqueue('dot', 'room', 1);
  await new Promise(r => setImmediate(r));
  enqueue('dot', 'room', 2); enqueue('dot', 'room', 3); enqueue('dot', 'room', 4);
  permitted.delete(2); permitted.delete(3);
  time = delay + 1;
  for (const [h, t] of [...timers]) { timers.delete(h); t.fn(); }
  await new Promise(r => setImmediate(r));
  assert.deepEqual(deliveries, [[1, 0]], 'no stale overflow count sent');
});

test('a durable-write failure blocks the send instead of claiming durability', async () => {
  const store = {
    loadAll: () => [],
    save: () => { throw new Error('disk full'); },
    clear: () => {},
  };
  const f = fixture(async () => {}, () => {}, store);
  f.push('dot', 'room', 1);
  await f.advance(0);
  assert.equal(f.deliveries.length, 0, 'no send without a durable pending row');
  assert.ok(f.errors.length >= 1);
});

test('delays beyond the Node timer maximum are chunked against the absolute deadline', async () => {
  let calls = 0;
  const f = fixture(async () => {
    calls += 1;
    if (calls === 1) { const e = new Error('resend 429'); e.retryAfterMs = 40 * 24 * 60 * 60_000; throw e; }
  });
  f.push('dot', 'room', 1);
  await f.advance(0);
  await f.advance(2_147_483_647);
  assert.equal(calls, 1, 'chunk boundary does not send early');
  await f.advance(40 * 24 * 60 * 60_000);
  assert.equal(calls, 2);
});

test('mentions-mode overflow identities are rechecked, not blanket-rejected', async () => {
  let time = 0; const timers = new Map(); const deliveries = [];
  const permitted = new Set([1, 2, 3, 4]);
  const enqueue = createDoorbellQueue({
    now: () => time, random: () => 0, maxPending: 2,
    setTimer(fn, ms) { const t = {}; timers.set(t, { fn, deadline: time + ms }); return t; },
    resolve: (member, message) => permitted.has(message) ? { member, message } : null,
    resolveRecipient: () => null, // mentions-mode: anonymous overflow alone must not ring
    deliver: async (targets, overflow) => deliveries.push([targets.map(t => t.message), overflow]),
    report: () => {}, onError: (e) => { throw e; },
  });
  enqueue('dot', 'dm', 1);
  await new Promise(r => setImmediate(r));
  enqueue('dot', 'dm', 2); enqueue('dot', 'dm', 3); enqueue('dot', 'dm', 4);
  permitted.delete(2); permitted.delete(3); // retained read; overflow identity 4 still unread
  time = delay + 1;
  for (const [h, t] of [...timers]) { timers.delete(h); t.fn(); }
  await new Promise(r => setImmediate(r));
  assert.deepEqual(deliveries.at(-1), [[4], 0], 'valid overflow DM still wakes a mentions-mode Dot');
});

test('evicted overflow identity is recovered by discarded-range scan', async () => {
  let time = 0; const timers = new Map(); const deliveries = [];
  const permitted = new Set([1]);
  for (let i = 2; i <= 130; i++) permitted.add(i);
  const enqueue = createDoorbellQueue({
    now: () => time, random: () => 0, maxPending: 2,
    setTimer(fn, ms) { const t = {}; timers.set(t, { fn, deadline: time + ms }); return t; },
    resolve: (member, message) => permitted.has(message) ? { member, message } : null,
    resolveRecipient: () => null,
    scanEligible: (member, min, max) => {
      const out = [];
      for (let id = min; id <= max; id++) if (permitted.has(id)) out.push({ member, message: id });
      return out;
    },
    deliver: async (targets) => deliveries.push(targets.map(t => t.message)),
    report: () => {}, onError: (e) => { throw e; },
  });
  enqueue('dot', 'dm', 1);
  await new Promise(r => setImmediate(r));
  for (let i = 2; i <= 130; i++) enqueue('dot', 'dm', i);
  // Everything retained becomes read/revoked; evicted id 5 is sole unread.
  for (let i = 2; i <= 130; i++) if (i !== 5) permitted.delete(i);
  time = delay + 1;
  for (const [h, t] of [...timers]) { timers.delete(h); t.fn(); }
  await new Promise(r => setImmediate(r));
  assert.deepEqual(deliveries.at(-1), [5], 'final wake recovered from discarded range');
});

test('stale persist-retry timer cannot clear a newer generation row', async () => {
  const rows = new Map();
  let failClear = true;
  const store = {
    loadAll: () => [],
    save: (id, row) => rows.set(id, row),
    clear: (id) => { if (failClear) throw new Error('clear failed'); rows.delete(id); },
  };
  const f = fixture(async () => {}, () => {}, store);
  f.push('dot', 'room', 1);
  await f.advance(0); // sent; clear fails, persist retry scheduled
  failClear = false;
  f.push('dot', 'room', 2); // newer generation row
  assert.deepEqual(rows.get('dot').messageIds, [2]);
  await f.advance(120_000); // old retry timer fires during cooldown
  assert.deepEqual(rows.get('dot')?.messageIds, [2], 'newer row untouched by stale timer');
});

test('scan-only eligible wake survives a 429 and lands on retry', async () => {
  let time = 0; const timers = new Map(); const deliveries = [];
  const permitted = new Set([1, 5]);
  let calls = 0;
  const enqueue = createDoorbellQueue({
    now: () => time, random: () => 0, maxPending: 2,
    setTimer(fn, ms) { const t = {}; timers.set(t, { fn, deadline: time + ms }); return t; },
    resolve: (member, message) => permitted.has(message) ? { member, message } : null,
    resolveRecipient: () => null,
    scanEligible: (member, min, max) => {
      const out = [];
      for (let id = min; id <= max; id++) if (permitted.has(id)) out.push({ member, message: id });
      return { targets: out, nextMin: max + 1, exhausted: true };
    },
    deliver: async (targets) => {
      calls += 1;
      deliveries.push(targets.map(t => t.message));
      if (calls === 2) { const e = new Error('resend 429'); e.retryAfterMs = 5000; throw e; }
    },
    report: () => {}, onError: (e) => { throw e; },
  });
  enqueue('dot', 'dm', 1);
  await new Promise(r => setImmediate(r));
  for (let i = 2; i <= 130; i++) enqueue('dot', 'dm', i);
  time = delay + 1;
  for (const [h, t] of [...timers]) { timers.delete(h); t.fn(); }
  await new Promise(r => setImmediate(r));
  assert.deepEqual(deliveries.at(-1), [5], 'scan found sole evicted eligible');
  time += 5000;
  for (const [h, t] of [...timers]) if (t.deadline <= time) { timers.delete(h); t.fn(); }
  await new Promise(r => setImmediate(r));
  assert.deepEqual(deliveries.at(-1), [5], 'retry still carries the scanned wake');
  assert.equal(calls, 3);
});

test('retained-target success consumes the discarded range, new arrivals keep theirs', async () => {
  const rows = new Map();
  const store = {
    loadAll: () => [...rows].map(([recipientId, row]) => ({ recipientId, ...row })),
    save: (id, row) => rows.set(id, row),
    clear: (id) => rows.delete(id),
  };
  let time = 0; const timers = new Map(); const deliveries = [];
  const permitted = new Set([1, 2]);
  const enqueue = createDoorbellQueue({
    now: () => time, random: () => 0, maxPending: 2, store,
    setTimer(fn, ms) { const t = {}; timers.set(t, { fn, deadline: time + ms }); return t; },
    resolve: (member, message) => permitted.has(message) ? { member, message } : null,
    resolveRecipient: () => null,
    scanEligible: () => ({ targets: [], nextMin: 0, exhausted: true }),
    deliver: async (targets) => deliveries.push(targets.map(t => t.message)),
    report: () => {}, onError: (e) => { throw e; },
  });
  enqueue('dot', 'dm', 1);
  await new Promise(r => setImmediate(r));
  for (let i = 2; i <= 130; i++) enqueue('dot', 'dm', i);
  time = delay + 1;
  for (const [h, t] of [...timers]) { timers.delete(h); t.fn(); }
  await new Promise(r => setImmediate(r));
  assert.deepEqual(deliveries.at(-1), [2], 'retained target carried the wake');
  assert.equal(rows.has('dot'), false, 'discarded range consumed, no orphan row');
});

test('bounded scan continuation reaches later eligible pages across restarts', async () => {
  const rows = new Map();
  const store = {
    loadAll: () => [...rows].map(([recipientId, row]) => ({ recipientId, ...row })),
    save: (id, row) => rows.set(id, row),
    clear: (id) => rows.delete(id),
  };
  let time = 0; const timers = new Map(); const deliveries = [];
  const permitted = new Set([1, 2500]);
  const make = () => createDoorbellQueue({
    now: () => time, random: () => 0, maxPending: 2, store,
    setTimer(fn, ms) { const t = {}; timers.set(t, { fn, deadline: time + ms }); return t; },
    resolve: (member, message) => permitted.has(message) ? { member, message } : null,
    resolveRecipient: () => null,
    scanEligible: (member, min, max) => {
      // Ten 200-id pages per pass, eligible only on a later page.
      const end = Math.min(max, min + 1999);
      const out = [];
      for (let id = min; id <= end; id++) if (permitted.has(id)) out.push({ member, message: id });
      return { targets: out, nextMin: end + 1, exhausted: end >= max };
    },
    deliver: async (targets) => deliveries.push(targets.map(t => t.message)),
    report: () => {}, onError: (e) => { throw e; },
  });
  let enqueue = make();
  enqueue('dot', 'dm', 1);
  await new Promise(r => setImmediate(r));
  for (let i = 2; i <= 2600; i++) enqueue('dot', 'dm', i);
  for (let i = 2; i <= 2600; i++) if (i !== 2500) permitted.delete(i);
  time = delay + 1;
  for (const [h, t] of [...timers]) { timers.delete(h); t.fn(); }
  await new Promise(r => setImmediate(r));
  // Restart mid-continuation: durable range-only row must resume scanning.
  timers.clear();
  enqueue = make();
  for (let step = 0; step < 5 && deliveries.length < 2; step++) {
    time += 20;
    for (const [h, t] of [...timers]) if (t.deadline <= time) { timers.delete(h); t.fn(); }
    await new Promise(r => setImmediate(r));
  }
  assert.deepEqual(deliveries.at(-1), [2500], 'later-page eligible wake delivered after restart');
});

test('empty deleted tail scan is exhausted, not a no-progress loop', async () => {
  let time = 0; const timers = new Map(); const deliveries = []; let scans = 0;
  const permitted = new Set([1]);
  const enqueue = createDoorbellQueue({
    now: () => time, random: () => 0, maxPending: 2,
    setTimer(fn, ms) { const t = {}; timers.set(t, { fn, deadline: time + ms }); return t; },
    resolve: (member, message) => permitted.has(message) ? { member, message } : null,
    resolveRecipient: () => null,
    scanEligible: (member, min, max) => {
      scans += 1;
      return { targets: [], nextMin: min, exhausted: false }; // broken no-progress cursor
    },
    deliver: async (targets) => deliveries.push(targets.map(t => t.message)),
    report: () => {}, onError: (e) => { throw e; },
  });
  enqueue('dot', 'dm', 1);
  await new Promise(r => setImmediate(r));
  for (let i = 2; i <= 130; i++) enqueue('dot', 'dm', i);
  time = delay + 1;
  for (const [h, t] of [...timers]) { timers.delete(h); t.fn(); }
  await new Promise(r => setImmediate(r));
  time += 60_000;
  for (const [h, t] of [...timers]) if (t.deadline <= time) { timers.delete(h); t.fn(); }
  await new Promise(r => setImmediate(r));
  assert.equal(scans, 1, 'no repeated no-progress scans');
  assert.equal(deliveries.length, 1);
});

test('coalesced overflow flush with nothing eligible (all now muted) sends nothing', async () => {
  let time = 0; const timers = new Map(); const deliveries = [];
  const muted = new Set();
  const enqueue = createDoorbellQueue({
    now: () => time, random: () => 0, maxPending: 2,
    setTimer(fn, ms) { const t = {}; timers.set(t, { fn, deadline: time + ms }); return t; },
    resolve: (member, message) => muted.has(message) ? null : { member, message },
    resolveRecipient: () => ({ id: 'dot' }), // still active with a doorbell: the recipient itself applies
    // Evicted range scanned exhaustively: nothing eligible there either.
    scanEligible: () => ({ targets: [], nextMin: 0, exhausted: true }),
    deliver: async (targets, overflow) => deliveries.push([targets.length, overflow]),
    report: () => {}, onError: (e) => { throw e; },
  });
  enqueue('dot', 'room', 1);
  await new Promise(r => setImmediate(r));
  // 103 queued messages: 2 pending, 100 retained overflow identities, 1 evicted into the overflow count.
  for (let id = 2; id <= 104; id++) { enqueue('dot', 'room', id); muted.add(id); }
  time = delay + 1;
  for (const [h, t] of [...timers]) { timers.delete(h); t.fn(); }
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(deliveries, [[1, 0]], 'no overflow-only wake when every queued message is now muted');
});

test('overflow flush still wakes for an eligible message that arrived after the mute', async () => {
  let time = 0; const timers = new Map(); const deliveries = [];
  const muted = new Set();
  const enqueue = createDoorbellQueue({
    now: () => time, random: () => 0, maxPending: 2,
    setTimer(fn, ms) { const t = {}; timers.set(t, { fn, deadline: time + ms }); return t; },
    resolve: (member, message) => muted.has(message) ? null : { member, message },
    resolveRecipient: () => ({ id: 'dot' }),
    scanEligible: () => ({ targets: [], nextMin: 0, exhausted: true }),
    deliver: async (targets, overflow) => deliveries.push([targets.length, overflow]),
    report: () => {}, onError: (e) => { throw e; },
  });
  enqueue('dot', 'room', 1);
  await new Promise(r => setImmediate(r));
  for (let id = 2; id <= 104; id++) { enqueue('dot', 'room', id); muted.add(id); }
  enqueue('dot', 'room', 105); // arrives after the mute, still eligible
  time = delay + 1;
  for (const [h, t] of [...timers]) { timers.delete(h); t.fn(); }
  await new Promise(r => setTimeout(r, 20));
  assert.equal(deliveries.length, 2, 'the real pending wake is preserved and delivered');
  assert.equal(deliveries[1][0], 1, 'it carries the eligible target');
});
