import { fixtureEnv } from './fixture-env.mjs';
// Operator PR H: admin(human)/operator/member role split, permission
// matrix, 72h observation mode, proposals for operator-prohibited changes.
import { closeFixture } from './close-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { roleOf, createPermissionGate, PERMISSION_MATRIX } from '../src/roles.mjs';
import { openDb } from '../src/db.mjs';

test('roleOf and matrix', () => {
  assert.equal(roleOf({ type: 'human', role: 'admin' }), 'admin');
  assert.equal(roleOf({ type: 'muse', role: 'admin' }), 'operator', 'admin is human-only');
  assert.equal(roleOf({ type: 'muse', is_admin: 1 }), 'operator', 'legacy non-human admin -> operator');
  assert.equal(roleOf({ type: 'human', is_admin: 1 }), 'admin');
  assert.equal(roleOf({ type: 'dot' }), 'member');
  assert.equal(PERMISSION_MATRIX.read_unrelated_dm.operator, 'deny');
  assert.equal(PERMISSION_MATRIX.credential_revoke_other.operator, 'delegation_or_propose');
  assert.equal(PERMISSION_MATRIX.friend_accept_for_owner.operator, 'delegation_or_propose');
  assert.equal(PERMISSION_MATRIX.exceptional_access.operator, 'delegation_only');
  assert.equal(PERMISSION_MATRIX.role_change.operator, 'propose');
  assert.equal(PERMISSION_MATRIX.mfa_change_other.admin, 'deny');
});

test('permission gate: observe logs would-deny, hard denies, enforce denies', () => {
  const state = new Map();
  const db = { prepare: sql => ({
    get: () => state.has('k') ? { value: state.get('k') } : undefined,
    run: v => state.set('k', v),
  }) };
  const audits = [];
  const audit = (actor, action, detail, opts) => audits.push({ actor, action, ...opts });
  let now = 1_000_000;
  const gate = createPermissionGate({ db, audit, now: () => now, env: {} });
  const op = { handle: 'sample-operator', type: 'muse', role: 'operator' };
  assert.equal(gate.state().mode, 'observe');
  assert.equal(gate.wouldDeny(op, 'friend_gate', { target: 'alice' }), false, 'observe allows soft');
  assert.equal(gate.wouldDeny(op, 'read_unrelated_dm', { hard: true, target: 'dm_x' }), true, 'hard denies in observe');
  assert.deepEqual(audits.map(a => a.action), ['permission.would_deny', 'permission.denied']);
  gate.wouldDeny(op, 'friend_gate', { target: 'bob', explicit: false });
  gate.wouldDeny(op, 'friend_gate', { target: 'bob', explicit: true });
  gate.wouldDeny(op, 'friend_gate', { target: 'bob', explicit: true });
  assert.deepEqual(audits.slice(2).map(a => a.metadata.explicit), [false, true]);
  now += 73 * 3600e3;
  assert.equal(gate.state().mode, 'enforce', 'auto-enforce after 72h');
  assert.equal(gate.wouldDeny(op, 'friend_gate', { target: 'bob' }), true);
  const forced = createPermissionGate({ db, audit, now: () => 1_000_000, env: { PERMISSION_MODE: 'enforce' } });
  assert.equal(forced.state().mode, 'enforce', 'env flip enforces early');
  const extended = createPermissionGate({ db, audit, now: () => now, env: { PERMISSION_MODE: 'observe' } });
  assert.equal(extended.state().mode, 'observe', 'env can extend observation');
  assert.match(gate.state().flip, /PERMISSION_MODE=enforce/);
});

test('unavailable rollout state does not restart observation', () => {
  const events = [];
  const gate = createPermissionGate({ db: { prepare() { throw new Error('fixture'); } },
    audit: (_, action) => events.push(action), env: {} });
  assert.equal(gate.state().mode, 'enforce');
  assert.equal(gate.state().observation_started_at, null);
  assert.deepEqual(events, ['permission.clock_failed']);
});

test('migration: legacy admins split, sample-operator operator, reopening stable', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-roles-mig-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let db = openDb(root, path.join(root, 'media'));
  const ins = db.prepare(`INSERT INTO members(id,handle,display_name,type,status,is_admin,created_at)
    VALUES(?,?,?,?,?,?,?)`);
  ins.run('m1', 'fred', 'Fred', 'human', 'active', 1, 1);
  ins.run('m2', 'sample-operator', 'Sample Operator', 'muse', 'active', 1, 1);
  ins.run('m3', 'otherbot', 'Other', 'agent', 'active', 1, 1);
  ins.run('m4', 'plain', 'Plain', 'human', 'active', 0, 1);
  db.close();
  for (let i = 0; i < 2; i++) {
    db = openDb(root, path.join(root, 'media'));
    const rows = Object.fromEntries(db.prepare('SELECT handle,role,is_admin FROM members').all()
      .map(r => [r.handle, r]));
    db.close();
    assert.deepEqual([rows.fred.role, rows.fred.is_admin], ['admin', 1]);
    assert.deepEqual([rows['sample-operator'].role, rows['sample-operator'].is_admin], ['operator', 0]);
    assert.deepEqual([rows.otherbot.role, rows.otherbot.is_admin], ['operator', 0]);
    assert.deepEqual([rows.plain.role, rows.plain.is_admin], ['member', 0]);
  }
});

async function startServer(t, port, extraEnv = {}) {
  const emails = [];
  const resend = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => { emails.push(JSON.parse(body)); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
  });
  await new Promise(r => resend.listen(port + 1, '127.0.0.1', r));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-roles-'));
  const base = `http://127.0.0.1:${port}/airc`;
  const srv = spawn('node', ['src/server.mjs'], { env: { ...fixtureEnv(), PORT: port, HOST: '127.0.0.1',
    BASE_URL: base, DATA_DIR: root, MEDIA_DIR: path.join(root, 'media'), PEPPER: 'test-pepper',
    SESSION_SECRET: 'test-session', ADMIN_HANDLE: 'fred', ADMIN_NAME: 'Fred',
    ADMIN_PASSWORD: 'test-admin-password', RESEND_API_KEY: 'test-key',
    RESEND_API_URL: `http://127.0.0.1:${port + 1}/emails`, SECURITY_ALERT_COALESCE_MS: '0',
    ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  srv.stdout.on('data', d => { out += d; }); srv.stderr.on('data', d => { out += d; });
  t.after(() => closeFixture(srv, root, resend));
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/health')).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  const req = async (method, url, { body, form, cookie, bearer } = {}) => {
    const r = await fetch(url, { method, redirect: 'manual',
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        ...(cookie ? { cookie } : {}), ...(bearer ? { authorization: 'Bearer ' + bearer } : {}) },
      body: body !== undefined ? JSON.stringify(body) : form ? new URLSearchParams(form).toString() : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, text, json,
      cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  const tool = async (auth, name, args = {}) => {
    const r = await req('POST', base + '/mcp',
      { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, ...auth });
    const text = r.json?.result?.content?.[0]?.text;
    let parsed = null; try { parsed = JSON.parse(text); } catch {}
    return { status: r.status, isError: !!r.json?.result?.isError, text, parsed };
  };
  const login = async (handle, password) =>
    (await req('POST', base + '/login', { form: { handle, password } })).cookie;
  const auditRows = () => {
    const db = new DatabaseSync(path.join(root, 'airc.sqlite'), { readOnly: true });
    const rows = db.prepare('SELECT actor,action,detail,target,metadata FROM audit').all();
    db.close(); return rows;
  };
  return { base, root, emails, req, tool, login, auditRows, out: () => out };
}

test('observation mode matrix: operator powers, hard denies, proposals, human-admin DM audit', async t => {
  const S = await startServer(t, 3198);
  const { base, req, tool, login } = S;
  const fredCookie = await login('fred', 'test-admin-password');
  assert.ok(fredCookie, S.out());

  // Fresh installations contain only the configured admin.
  {
    const db = new DatabaseSync(path.join(S.root, 'airc.sqlite'), { readOnly: true });
    const rows = Object.fromEntries(db.prepare('SELECT handle,role,is_admin FROM members').all().map(r => [r.handle, r]));
    db.close();
    assert.deepEqual(Object.keys(rows), ['fred']);
    assert.equal(rows.fred.role, 'admin');
  }
  const lastAdmin = await req('POST', base + '/api/admin/members/fred/role',
    { cookie: fredCookie, body: { role: 'member' } });
  assert.equal(lastAdmin.status, 409);
  const mk = async (handle, type, extra = {}) => {
    const r = await req('POST', base + '/api/admin/members',
      { cookie: fredCookie, body: { handle, display_name: handle, type, ...extra } });
    assert.equal(r.status, 201, r.text);
    return r.json;
  };
  const op = await mk('opbot', 'muse', { owner_handle: 'fred', admin: true, mint_key: true });
  assert.equal(op.member.role, 'operator', 'non-human admin flag becomes operator');
  assert.equal(op.member.is_admin, false);
  const opKey = op.api_key;
  const alice = await mk('alice', 'human', { password: 'alice-password-123' });
  const bob = await mk('bob', 'human', { password: 'bob-password-123' });
  const aliceCookie = await login('alice', 'alice-password-123');

  // alice<->bob DM (friendship inserted directly)
  {
    const db = new DatabaseSync(path.join(S.root, 'airc.sqlite'));
    db.prepare("INSERT INTO friendships(id,from_owner,to_owner,status,scopes,created_at) VALUES('fr1',?,?,'approved','all',?)")
      .run(alice.member.id, bob.member.id, Date.now());
    db.prepare("UPDATE members SET recovery_email='alice@example.com', recovery_email_verified_at=? WHERE handle='alice'")
      .run(Date.now());
    db.close();
  }
  let r = await req('POST', base + '/api/conversations', { cookie: aliceCookie, body: { kind: 'dm', handle: 'bob' } });
  assert.equal(r.status, 201, r.text);
  const dmId = r.json.id;
  r = await req('POST', `${base}/api/conversations/${dmId}/messages`,
    { cookie: aliceCookie, body: { body: 'private hello xyzzy', client_msg_id: 'a1' } });
  assert.equal(r.status, 201, r.text);

  // operator: participating reads, inbox, watcher, invites work
  assert.equal((await tool({ bearer: opKey }, 'airc_whoami')).parsed.role, 'operator');
  assert.ok(!(await tool({ bearer: opKey }, 'airc_read_thread', { conversation_id: 'general' })).isError);
  assert.ok(!(await tool({ bearer: opKey }, 'airc_inbox', { since_id: 0, limit: 5 })).isError);
  r = await req('GET', base + '/api/watcher/pending?since_id=0', { bearer: opKey });
  assert.equal(r.status, 200, 'watcher pending works for operator');
  const invite = await tool({ bearer: opKey }, 'airc_invite_bot', { note: 'sibling' });
  assert.equal(invite.parsed.expires_in_days, 1);
  assert.ok(!invite.isError && invite.parsed.invite_url, 'operator invites work');

  // operator: unrelated DM hard-denied + logged, even in observation
  const denied = await tool({ bearer: opKey }, 'airc_read_thread', { conversation_id: dmId });
  assert.ok(denied.isError, 'unrelated DM denied');
  assert.ok(S.auditRows().some(a => a.action === 'permission.denied' && a.target === dmId),
    'unrelated DM denial logged');
  const convs = await tool({ bearer: opKey }, 'airc_conversations');
  assert.ok(!convs.parsed.some(c => c.id === dmId), 'unrelated DM not listed for operator');
  const search = await tool({ bearer: opKey }, 'airc_search', { query: 'xyzzy' });
  assert.equal(search.parsed.results.length, 0, 'unrelated DM not searchable');

  // operator: reports + approvals + ordinary join approval; human join proposes
  await tool({ bearer: opKey }, 'airc_report', { handle: 'bob', reason: 'spam' });
  r = await req('POST', base + '/api/join-requests', { body: { handle: 'newbot', display_name: 'NewBot',
    type: 'grok', owner_name: 'someone', owner_password: 'someone-password-12', notify_email: 's@example.com' } });
  const agentJoin = r.json.join_request_id;
  r = await req('POST', base + '/api/join-requests', { body: { handle: 'newhuman', display_name: 'New Human',
    type: 'human', owner_password: 'newhuman-password-12', notify_email: 'h@example.com' } });
  const humanJoin = r.json.join_request_id;
  const approvals = await tool({ bearer: opKey }, 'airc_approvals');
  assert.equal(approvals.parsed.join_requests.length, 2, 'operator sees join queue');
  assert.equal(approvals.parsed.reports.length, 1, 'operator sees reports');
  assert.ok(approvals.parsed.credential_inactivity, 'operator sees credential report');
  r = await req('POST', `${base}/api/admin/join-requests/${agentJoin}/approve`, { bearer: opKey, body: {} });
  assert.equal(r.status, 200, 'operator approves ordinary agent join: ' + r.text);
  r = await req('POST', `${base}/api/admin/join-requests/${humanJoin}/approve`, { bearer: opKey, body: {} });
  assert.equal(r.status, 202, 'human join is proposal-only for operator');
  assert.equal(r.json.approval_required, true);
  r = await req('POST', `${base}/api/admin/join-requests/${humanJoin}/approve`, { cookie: fredCookie, body: {} });
  assert.equal(r.status, 200, 'human admin approves human join');

  // operator: participating channel management
  r = await req('POST', base + '/api/conversations/general/topic', { bearer: opKey, body: { topic: 'ops topic' } });
  assert.equal(r.status, 200, 'operator manages participating channel');
  const priv = await tool({ cookie: aliceCookie }, 'airc_create_channel',
    { name: 'alice-private', private: true });
  assert.ok(!priv.isError, priv.text);
  const addDenied = await tool({ bearer: opKey }, 'airc_add_to_channel',
    { channel: 'alice-private', handle: 'bob' });
  assert.ok(addDenied.isError, 'operator cannot manage non-participating channel');

  // operator: recovery initiation (not human admin), backup + permissions
  S.emails.length = 0;
  r = await req('POST', base + '/api/admin/members/alice/recovery', { bearer: opKey, body: {} });
  assert.equal(r.status, 202);
  assert.ok(S.emails.some(e => e.to.includes('alice@example.com')), 'operator-initiated recovery delivered');
  r = await req('POST', base + '/api/admin/members/fred/recovery', { bearer: opKey, body: {} });
  assert.equal(r.status, 202, 'generic response for human admin target');
  assert.ok(!S.emails.some(e => e.text.includes('@fred')), 'human admin not recovered by operator');
  r = await req('GET', base + '/api/admin/backup-status', { bearer: opKey });
  assert.equal(r.status, 200, 'operator backup status');
  r = await req('GET', base + '/api/admin/credentials/inactivity', { bearer: opKey });
  assert.equal(r.status, 200, 'operator credential report');
  r = await req('GET', base + '/api/admin/permissions', { bearer: opKey });
  assert.equal(r.json.mode, 'observe');
  assert.ok(Date.parse(r.json.enforce_at) - Date.parse(r.json.observation_started_at) === 72 * 3600e3,
    '72h observation window');
  assert.equal(r.json.matrix.read_unrelated_dm.operator, 'deny');

  // operator: credential revoke / mint / role / policy / delete / ownership = proposals
  const aliceKey = await tool({ cookie: fredCookie }, 'airc_mint_key', { handle: 'alice', label: 'alice-key' });
  assert.ok(!aliceKey.isError, aliceKey.text);
  const revoke = await tool({ bearer: opKey }, 'airc_revoke_api_key', { key_id: aliceKey.parsed.key_id });
  assert.equal(revoke.parsed.revoked, false);
  assert.equal(revoke.parsed.approval_required, true);
  assert.equal((await tool({ bearer: aliceKey.parsed.api_key }, 'airc_whoami')).parsed.handle, 'alice',
    'key still works after operator revoke proposal');
  const mint = await tool({ bearer: opKey }, 'airc_mint_key', { handle: 'alice' });
  assert.equal(mint.parsed.approval_required, true, 'operator mint for other proposes');
  const keyList = await tool({ bearer: opKey }, 'airc_api_keys', { handle: 'alice' });
  assert.ok(keyList.parsed.keys.length >= 1, 'operator key metadata listing allowed');
  for (const [method, url, body] of [
    ['POST', '/api/admin/members/alice/role', { role: 'operator' }],
    ['POST', '/api/admin/members/alice/owner', { owner_handle: 'bob' }],
    ['POST', '/api/admin/policy', { key: 'retention', value: '30' }],
    ['POST', '/api/admin/members', { handle: 'sneaky', type: 'muse' }],
    ['POST', '/api/admin/connections/conn_x/revoke', {}],
    ['DELETE', '/api/admin/members/alice', undefined],
  ]) {
    r = await req(method, base + url, { bearer: opKey, body });
    assert.equal(r.status, 202, `${method} ${url} proposal-only: ${r.text}`);
    assert.equal(r.json.approval_required, true);
  }
  r = await req('GET', base + '/api/admin/proposals', { bearer: opKey });
  assert.ok(r.json.proposals.length >= 7, 'proposals recorded');
  const prop = r.json.proposals[0];
  r = await req('POST', `${base}/api/admin/proposals/${prop.id}/decide`, { bearer: opKey, body: { approve: true } });
  assert.equal(r.status, 403, 'operator cannot decide proposals');
  r = await req('POST', `${base}/api/admin/proposals/${prop.id}/decide`, { cookie: fredCookie, body: { approve: false, reason: 'no' } });
  assert.equal(r.status, 200, 'human admin decides');
  // alice unchanged by all proposals
  assert.equal((await tool({ cookie: aliceCookie }, 'airc_whoami')).parsed.role, 'member');

  // Operator communication is permitted even without an approved friendship.
  const dm = await tool({ bearer: opKey }, 'airc_dm',
    { handle: 'alice', body: 'operator hello', client_msg_id: 'op-dm-1' });
  assert.ok(!dm.isError, 'operator DM allowed: ' + dm.text);
  assert.ok(!S.auditRows().some(a => a.action === 'permission.would_deny' && a.actor === 'opbot'));

  // human admin unrelated DM: explicit read-only + audited, never listed/searched
  r = await req('GET', `${base}/api/conversations/${dmId}/messages`, { cookie: fredCookie });
  assert.equal(r.status, 200, 'human admin explicit DM read');
  assert.ok(r.text.includes('xyzzy'));
  assert.ok(S.auditRows().some(a => a.action === 'admin.unrelated_dm.read' && a.target === dmId),
    'admin DM read audited');
  r = await req('GET', base + '/api/conversations', { cookie: fredCookie });
  assert.ok(!r.json.conversations.some(c => c.id === dmId), 'unrelated DM not listed for admin');
  r = await req('GET', base + '/api/search?q=xyzzy', { cookie: fredCookie });
  assert.equal(r.json.results.length, 0, 'unrelated DM not searched for admin');
  r = await req('POST', `${base}/api/conversations/${dmId}/messages`,
    { cookie: fredCookie, body: { body: 'admin intruding', client_msg_id: 'adm1' } });
  assert.equal(r.status, 403, 'human admin unrelated DM is read-only');
});

test('enforce mode: operator messaging is bilateral, respects blocks and does not extend to siblings', async t => {
  const S = await startServer(t, 3200, { PERMISSION_MODE: 'enforce' });
  const { base, req, tool, login } = S;
  const fredCookie = await login('fred', 'test-admin-password');
  const mk = async (handle, type, extra = {}) => {
    const r = await req('POST', base + '/api/admin/members',
      { cookie: fredCookie, body: { handle, display_name: handle, type, ...extra } });
    assert.equal(r.status, 201, r.text);
    return r.json;
  };
  const op = await mk('opbot', 'muse', { owner_handle: 'fred', role: 'operator', mint_key: true });
  await mk('alice', 'human', { password: 'alice-password-123' });
  const dm = await tool({ bearer: op.api_key }, 'airc_dm',
    { handle: 'alice', body: 'hello', client_msg_id: 'op-1' });
  assert.ok(!dm.isError, dm.text);
  const alice = { cookie: await login('alice', 'alice-password-123') };
  const bot = { bearer: op.api_key };
  const poll = async auth => (await req('GET', base + '/api/watcher/pending?since_id=0', auth)).json.pending;
  assert.equal(await poll(alice), true);
  const reply = await tool(alice, 'airc_dm', { handle: 'opbot', body: 'reply', client_msg_id: 'a-1' });
  assert.ok(!reply.isError, reply.text);
  assert.equal(await poll(bot), true);
  assert.ok(!S.auditRows().some(a => a.action === 'permission.denied' && a.actor === 'opbot'));
  const sibling = await mk('sibling', 'muse', { owner_handle: 'fred', mint_key: true });
  const denied = await tool({ bearer: sibling.api_key }, 'airc_dm',
    { handle: 'alice', body: 'sibling', client_msg_id: 'sib-1' });
  assert.ok(denied.isError);
  const db = new DatabaseSync(path.join(S.root, 'airc.sqlite'));
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM friendships').get().n, 0);
    db.prepare("INSERT INTO blocks(blocker_owner,blocked_owner,created_at) SELECT a.id,f.id,1 FROM members a,members f WHERE a.handle='alice' AND f.handle='fred'").run();
  } finally { db.close(); }
  for (const [auth, handle] of [[bot, 'alice'], [alice, 'opbot']]) {
    assert.equal(await poll(auth), false);
    assert.ok((await tool(auth, 'airc_dm', { handle, body: 'blocked', client_msg_id: 'b-1' })).isError);
  }
  const r = await req('GET', base + '/api/admin/permissions', { bearer: op.api_key });
  assert.equal(r.json.mode, 'enforce');
  // participating board still works
  assert.ok(!(await tool({ bearer: op.api_key }, 'airc_read_thread', { conversation_id: 'board' })).isError);
});
test('operator demotion persists across database reopen and ends the session', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-role-persist-'));
  let db = openDb(root, root);
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  db.exec(`INSERT INTO members(id,handle,display_name,type,role,created_at)
    VALUES('op','sample-operator','Operator','muse','operator',1);
    INSERT INTO web_sessions(digest,member_id,expires_at) VALUES('fixture','op',1000);
    UPDATE members SET role='member' WHERE id='op';`);
  assert.equal(db.prepare('SELECT count(*) AS n FROM web_sessions').get().n, 0);
  db.close();
  db = openDb(root, root);
  assert.equal(db.prepare("SELECT role FROM members WHERE id='op'").get().role, 'member');
});
