import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.mjs';
import { createBridges } from '../src/bridges.mjs';
import { makeSha } from '../src/util.mjs';
import { createAudit, requestIdFor } from '../src/audit.mjs';

const alice = { id: 'alice' };
const bob = { id: 'bob' };
const pair = { action: 'pair', label: 'Desk' };
const start = 1700000000000;
const lifetime = 90 * 86400000;
const session = { id: 'X_-'.repeat(14) + 'A', provider: 'codex', model: 'gpt-5.4', state: 'idle' };
const usage = { provider: 'claude', minutes: 300, remaining: 12.5, resetAt: start + 60000 };
const data = { sessions: [session], windows: [usage] };
const sha = makeSha('bridge-test');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-bridges-'));
  const db = openDb(dir, dir);
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true }); });
  db.exec(`INSERT INTO members(id,handle,display_name,type,owner_id,created_at) VALUES
    ('alice','alice','Alice','human',NULL,1),('bob','bob','Bob','human',NULL,1),
    ('bot','bot','Bot','agent','alice',1)`);
  let time = start;
  const options = { db, sha, now: () => time };
  const api = createBridges(options);
  const { host, token } = api.act(alice, pair);
  return { ...api, ...options, host, token, header: 'Bearer ' + token,
    advance: ms => { time += ms; }, desk: () => api.snapshot(alice).hosts[0] };
}

test('pairing stores only the hash, reports stay in memory and rotation invalidates pending uploads', t => {
  const { db, now, host, token, header, desk, authorize, report, act, advance } = fixture(t);
  assert.match(token, /^airc_bridge_[A-Za-z0-9_-]{43}$/);
  const offline = { id: host, label: 'Desk', createdAt: start, lastUsedAt: null,
    expiresAt: start + lifetime, online: false, sessions: [], windows: [] };
  assert.deepEqual(desk(), offline);
  assert.equal(authorize(header), host);
  for (const bad of [null, token, [header], header + '=', header.slice(0, -1), header.replace('bridge', 'live')])
    assert.throws(() => authorize(bad), { status: 401 });
  advance(1);
  report(header, data);
  assert.deepEqual(desk(), { ...offline, online: true, lastUsedAt: now(), ...data });
  assert.deepEqual({ ...db.prepare('SELECT * FROM bridge_tokens').get() }, {
    id: host, label: 'Desk', owner_id: 'alice', token_hash: sha(token),
    created_at: start, last_used_at: now(), expires_at: start + lifetime,
  });
  const other = createBridges({ db, sha, now });
  assert.deepEqual(other.snapshot(alice).hosts, [{ ...offline, lastUsedAt: now() }]);
  other.report(header, data);
  advance(1);
  const rotated = act(alice, { action: 'rotate', host });
  assert.equal(rotated.host, host);
  assert.throws(() => authorize(header), { status: 401 });
  assert.throws(() => report(header, data), { status: 401 });
  assert.deepEqual(desk(), { ...offline, createdAt: now(), expiresAt: now() + lifetime });
  assert.equal(other.snapshot(alice).hosts[0].online, false);
  const fresh = 'Bearer ' + rotated.token;
  assert.equal(authorize(fresh), host);
  report(fresh, data);
  assert.deepEqual(act(alice, { action: 'revoke', host }), { host });
  assert.equal(desk(), undefined);
  assert.throws(() => report(fresh, data), { status: 401 });
  assert.throws(() => authorize(fresh), { status: 401 });
  assert.equal(db.prepare('SELECT count(*) AS n FROM bridge_tokens').get().n, 0);
});

test('only active human owners can manage hosts and account disable permanently revokes access', t => {
  const { db, host, header, act, snapshot, authorize, report } = fixture(t);
  report(header, data);
  assert.deepEqual(snapshot(bob), { hosts: [] });
  for (const action of ['rotate', 'revoke'])
    assert.throws(() => act(bob, { action, host }), { status: 404 });
  const second = act(bob, pair);
  assert.equal(snapshot(bob).hosts[0].online, false);
  db.exec("UPDATE members SET status='disabled' WHERE id='alice'");
  for (const member of [alice, { id: 'bot', type: 'human' }, { id: 'missing' }]) {
    assert.throws(() => act(member, pair), { status: 403 });
    assert.throws(() => snapshot(member), { status: 403 });
  }
  db.exec("UPDATE members SET status='active' WHERE id='alice'");
  assert.deepEqual(snapshot(alice), { hosts: [] });
  assert.throws(() => authorize(header), { status: 401 });
  assert.throws(() => report(header, data), { status: 401 });
  assert.equal(authorize('Bearer ' + second.token), second.host);
});

test('pairing requires unique bounded labels and allows up to twelve machines per owner', t => {
  const { act, snapshot } = fixture(t);
  for (const label of [null, [], '  ', ' Desk ', 'a\0b', 'a'.repeat(49)])
    assert.throws(() => act(alice, { ...pair, label }), { status: 400 });
  for (let i = 1; i < 12; i++) act(alice, { ...pair, label: 'machine ' + i });
  assert.throws(() => act(alice, { ...pair, label: 'overflow' }), { status: 400 });
  assert.equal(snapshot(alice).hosts.length, 12);
  assert.ok(act(bob, pair).token);
});

test('reports retain only model IDs known to the session provider', t => {
  const { report, desk, header } = fixture(t);
  const codex = { id: session.id, provider: 'codex', state: 'working' };
  const claude = { id: 'C'.repeat(43), provider: 'claude', state: 'blocked' };
  const astra = 'gpt-6.3-astra';
  const sonnet = 'claude-sonnet-5-5';
  function reported(codexModel, claudeModel) {
    const sessions = [{ ...codex, model: codexModel }, { ...claude, model: claudeModel }];
    report(header, { sessions, windows: [] });
    return desk().sessions;
  }

  assert.deepEqual(reported(astra, sonnet), [{ ...codex, model: astra }, { ...claude, model: sonnet }]);
  assert.deepEqual(reported('desk.alias', 'team:default'), [codex, claude]);
  assert.deepEqual(reported('gpt-99.9', 'claude-sonnet-99-9'), [codex, claude]);
  assert.deepEqual(reported(sonnet, astra), [codex, claude]);
});

test('reports have a restricted schema and invalid updates leave the last good report intact', t => {
  const { report, desk, header, advance } = fixture(t);
  report(header, data);
  advance(1);
  const badSessions = [{ id: 'local-path' }, { id: 'x'.repeat(42) }, { id: 'x'.repeat(44) },
    { id: '/'.repeat(43) }, { id: [session.id] }, { provider: 'other' }, { state: 'running' },
    { model: '/private' }, { prompt: 'private' }];
  const badWindows = [{ provider: 'other' }, { minutes: 0 }, { minutes: 525601 }, { remaining: 101 },
    { remaining: NaN }, { resetAt: 1.5 }, { resetAt: 8640000000000001 }, { path: 'private' }];
  for (const invalid of [null, {}, { ...data, extra: true }, { ...data, sessions: Array(201).fill(session) },
    { ...data, windows: Array(17).fill(usage) },
    ...badSessions.map(fields => ({ ...data, sessions: [{ ...session, ...fields }] })),
    ...badWindows.map(fields => ({ ...data, windows: [{ ...usage, ...fields }] }))])
    assert.throws(() => report(header, invalid), { status: 400 });
  assert.equal(desk().lastUsedAt, start);
  assert.deepEqual(desk().sessions, data.sessions);
  assert.deepEqual(desk().windows, data.windows);
});

test('windows reset independently, a new report refreshes the timeout and idle cleanup needs no reader', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { report, header, advance, desk } = fixture(t);
  report(header, data);
  advance(60000);
  t.mock.timers.tick(60000);
  assert.deepEqual(desk().windows, []);
  report(header, data);
  t.mock.timers.tick(179999);
  assert.equal(desk().online, true);
  // Keep the injected clock fixed to verify that the timer itself removes telemetry.
  t.mock.timers.tick(1);
  assert.equal(desk().online, false);
  assert.deepEqual(desk().sessions, []);
});

test('snapshot enforces freshness and token expiry even before timers run', t => {
  const { desk, advance, report, header, authorize } = fixture(t);
  report(header, data);
  advance(180000);
  assert.equal(desk().online, false);
  advance(lifetime - 180001);
  report(header, data);
  assert.equal(desk().online, true);
  advance(1);
  assert.equal(desk().online, false);
  assert.throws(() => authorize(header), { status: 401 });
  assert.throws(() => report(header, data), { status: 401 });
});

test('bridge tokens stay out of audit rows, request ids and structured logs', t => {
  const { db, now, token } = fixture(t);
  const lines = [];
  const audit = createAudit({ db, now, log: line => lines.push(line) });
  const requestId = requestIdFor({ headers: { 'x-request-id': 'trace-' + token } });
  audit('alice', 'bridge.pair', token, { requestId, target: token, metadata: { value: token } });
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes(token));
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM audit').all()).includes(token));
});
