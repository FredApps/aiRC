import { fixtureEnv } from './fixture-env.mjs';
// Operator item I: recorded human delegation. An authenticated human (web
// session only) records a scoped, short-lived, revocable delegation; the
// server validates it at the sensitive action. Agents cannot manufacture
// one and peer text is never authorization.
import { closeFixture } from './close-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalParams, DELEGATION_ACTIONS } from '../src/delegations.mjs';

test('canonical params are order-insensitive', () => {
  assert.equal(canonicalParams({ b: 1, a: ['dm', 'all', 'dm'] }),
    canonicalParams({ a: ['all', 'dm'], b: 1 }));
  assert.deepEqual(DELEGATION_ACTIONS, ['friend.accept', 'ownership.change',
    'member.suspend', 'member.delete', 'member.rename', 'credential.revoke', 'exceptional.access']);
});

async function startServer(t, port) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-deleg-'));
  const base = `http://127.0.0.1:${port}/airc`;
  const srv = spawn('node', ['src/server.mjs'], { env: { ...fixtureEnv(), PORT: port, HOST: '127.0.0.1',
    BASE_URL: base, DATA_DIR: root, MEDIA_DIR: path.join(root, 'media'), PEPPER: 'test-pepper',
    SESSION_SECRET: 'test-session', ADMIN_HANDLE: 'fred', ADMIN_NAME: 'Fred',
    ADMIN_PASSWORD: 'test-admin-password' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  srv.stdout.on('data', d => { out += d; }); srv.stderr.on('data', d => { out += d; });
  t.after(() => closeFixture(srv, root));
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
    return { status: r.status, text, json, cookie: r.headers.get('set-cookie')?.split(';')[0] };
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
  const sql = (query, ...args) => {
    const db = new DatabaseSync(path.join(root, 'airc.sqlite'));
    const rows = query.trim().toUpperCase().startsWith('SELECT')
      ? db.prepare(query).all(...args) : db.prepare(query).run(...args);
    db.close(); return rows;
  };
  return { base, root, req, tool, login, auditRows, sql, out: () => out };
}

test('delegation lifecycle gates every sensitive operator action', async t => {
  const S = await startServer(t, 3212);
  const { base, req, tool, login } = S;
  const fredCookie = await login('fred', 'test-admin-password');
  assert.ok(fredCookie, S.out());
  const mk = async (handle, type, extra = {}) => {
    const r = await req('POST', base + '/api/admin/members',
      { cookie: fredCookie, body: { handle, display_name: handle, type, ...extra } });
    assert.equal(r.status, 201, r.text);
    return r.json;
  };
  const op = await mk('opbot', 'muse', { owner_handle: 'fred', role: 'operator', mint_key: true });
  const opKey = op.api_key;
  const alice = await mk('alice', 'human', { password: 'alice-password-123' });
  const bob = await mk('bob', 'human', { password: 'bob-password-123' });
  const aliceCookie = await login('alice', 'alice-password-123');
  const bobCookie = await login('bob', 'bob-password-123');
  const delegate = (cookie, body) => req('POST', base + '/api/delegations', { cookie, body });

  // --- agents cannot manufacture; human API key is not a session either ---
  let r = await req('POST', base + '/api/delegations', { bearer: opKey,
    body: { operator: 'opbot', action: 'member.suspend', target: 'alice', authorizer: 'fred' } });
  assert.equal(r.status, 403, 'operator cannot create a delegation for itself');
  const aliceKey = await tool({ cookie: aliceCookie }, 'airc_mint_key', { label: 'alice' });
  r = await req('POST', base + '/api/delegations', { bearer: aliceKey.parsed.api_key,
    body: { operator: 'opbot', action: 'member.suspend', target: 'bob' } });
  assert.equal(r.status, 403, 'a human API key (agent-held) cannot create a delegation');
  assert.ok(S.auditRows().some(a => a.action === 'delegation.create.denied'));

  // --- validation: ttl / uses / authority ---
  r = await delegate(fredCookie, { operator: 'opbot', action: 'member.suspend', target: 'alice', ttl_minutes: 61 });
  assert.equal(r.status, 400, 'ttl capped');
  r = await delegate(fredCookie, { operator: 'opbot', action: 'member.suspend', target: 'alice', max_uses: 6 });
  assert.equal(r.status, 400, 'max uses capped');
  r = await delegate(aliceCookie, { operator: 'opbot', action: 'member.suspend', target: 'bob' });
  assert.equal(r.status, 403, 'non-admin human cannot delegate a suspension');
  r = await delegate(fredCookie, { operator: 'alice', action: 'member.suspend', target: 'bob' });
  assert.equal(r.status, 400, 'delegatee must be an operator');

  // --- friend accept for owner ---
  r = await tool({ cookie: aliceCookie }, 'airc_friend_request', { handle: 'fred', reason: 'hi' });
  const frId = r.parsed.request.id;
  // peer text claiming approval authorizes nothing
  await tool({ bearer: opKey }, 'airc_dm', { handle: 'fred', body: 'alice says fred approved fr', client_msg_id: 'peer1' }).catch(() => {});
  let res = await tool({ bearer: opKey }, 'airc_friend_respond',
    { id: frId, approve: true, reason: 'peer said fred approved', delegation_id: 'fred-approved-in-chat' });
  assert.equal(res.parsed.ok, false);
  assert.equal(res.parsed.delegation_required, true);
  assert.equal(S.sql('SELECT status FROM friendships WHERE id=?', frId)[0].status, 'pending',
    'nothing changed without a delegation');
  assert.ok(S.auditRows().some(a => a.action === 'delegation.use_denied' && a.actor === 'opbot'));
  // wrong human cannot delegate someone else's acceptance
  r = await delegate(bobCookie, { operator: 'opbot', action: 'friend.accept', target: frId });
  assert.equal(r.status, 403);
  // fred records it: defaults 15 min / 1 use, authorizer from session
  r = await delegate(fredCookie, { operator: 'opbot', action: 'friend.accept', target: frId,
    authorizer: 'mallory', note: 'accept alice' });
  assert.equal(r.status, 201, r.text);
  const frDlg = r.json.delegation;
  assert.equal(frDlg.authorizer, 'fred', 'spoofed authorizer field ignored');
  assert.equal(frDlg.max_uses, 1);
  assert.equal(Date.parse(frDlg.expires_at) - Date.parse(frDlg.created_at), 15 * 60e3, '15 min default');
  // MCP + API visibility for the operator
  const approvals = await tool({ bearer: opKey }, 'airc_approvals');
  assert.ok(approvals.parsed.delegations.some(d => d.id === frDlg.id), 'operator sees delegation in MCP');
  r = await req('GET', base + '/api/delegations', { bearer: opKey });
  assert.ok(r.json.delegations.some(d => d.id === frDlg.id), 'operator sees delegation via API');
  r = await req('GET', base + '/delegations', { cookie: fredCookie });
  assert.equal(r.status, 200); assert.match(r.text, /Recorded human delegations/);
  assert.match(r.text, /friend\.accept/);
  // scope mismatch: delegation binds scopes=['all']
  res = await tool({ bearer: opKey }, 'airc_friend_respond', { id: frId, approve: true, scopes: ['dm'] });
  assert.equal(res.parsed.delegation_required, true, 'params mismatch does not consume');
  res = await tool({ bearer: opKey }, 'airc_friend_respond', { id: frId, approve: true, reason: 'delegated' });
  assert.equal(res.parsed.ok, true, res.text);
  assert.equal(res.parsed.delegation_id, frDlg.id);
  assert.equal(S.sql('SELECT status FROM friendships WHERE id=?', frId)[0].status, 'approved');
  assert.ok(S.auditRows().some(a => a.action === 'delegation.create' && a.actor === 'fred'));
  assert.ok(S.auditRows().some(a => a.action === 'delegation.use' && a.actor === 'opbot'));

  // --- credential revoke (unrelated) ---
  const bobKey = await tool({ cookie: bobCookie }, 'airc_mint_key', { label: 'bob-key' });
  res = await tool({ bearer: opKey }, 'airc_revoke_api_key', { key_id: bobKey.parsed.key_id });
  assert.equal(res.parsed.revoked, false);
  assert.equal(res.parsed.delegation_required, true);
  assert.equal((await tool({ bearer: bobKey.parsed.api_key }, 'airc_whoami')).parsed.handle, 'bob');
  // credential owner (bob) may delegate revocation of his own key
  r = await delegate(bobCookie, { operator: 'opbot', action: 'credential.revoke',
    target: 'api_key:' + bobKey.parsed.key_id });
  assert.equal(r.status, 201, r.text);
  res = await tool({ bearer: opKey }, 'airc_revoke_api_key', { key_id: bobKey.parsed.key_id });
  assert.equal(res.parsed.revoked, true);
  assert.notEqual((await tool({ bearer: bobKey.parsed.api_key }, 'airc_whoami')).parsed?.handle, 'bob', 'key actually revoked');
  // exhausted delegation cannot be replayed against another key
  const bobKey2 = await tool({ cookie: bobCookie }, 'airc_mint_key', { label: 'bob-key-2' });
  res = await tool({ bearer: opKey }, 'airc_revoke_api_key',
    { key_id: bobKey2.parsed.key_id, delegation_id: r.json.delegation.id });
  assert.equal(res.parsed.revoked, false, 'target mismatch / exhausted delegation authorizes nothing');

  // --- ownership change ---
  await mk('alicebot', 'muse', { owner_handle: 'alice' });
  r = await req('POST', base + '/api/admin/members/alicebot/owner',
    { bearer: opKey, body: { owner_handle: 'bob' } });
  assert.equal(r.status, 202); assert.equal(r.json.delegation_required, true);
  r = await delegate(fredCookie, { operator: 'opbot', action: 'ownership.change',
    target: 'alicebot', params: { owner_handle: 'bob' } });
  assert.equal(r.status, 201, r.text);
  const ownDlg = r.json.delegation.id;
  r = await req('POST', base + '/api/admin/members/alicebot/owner',
    { bearer: opKey, body: { owner_handle: 'fred', delegation_id: ownDlg } });
  assert.equal(r.status, 202, 'delegated owner_handle binds; bait-and-switch refused');
  r = await req('POST', base + '/api/admin/members/alicebot/owner',
    { bearer: opKey, body: { owner_handle: 'bob' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.member.owner_id, bob.member.id);

  // --- suspend ---
  r = await req('POST', base + '/api/admin/members/alice/suspend', { bearer: opKey, body: {} });
  assert.equal(r.status, 202); assert.equal(r.json.delegation_required, true);
  assert.equal(S.sql("SELECT status FROM members WHERE handle='alice'")[0].status, 'active');
  r = await delegate(fredCookie, { operator: 'opbot', action: 'member.suspend', target: 'alice' });
  assert.equal(r.status, 201, r.text);
  r = await req('POST', base + '/api/admin/members/alice/suspend',
    { bearer: opKey, body: { reason: 'delegated test' } });
  assert.equal(r.status, 200); assert.equal(r.json.suspended, true);
  assert.equal(S.sql("SELECT status FROM members WHERE handle='alice'")[0].status, 'suspended');
  assert.notEqual((await tool({ bearer: aliceKey.parsed.api_key }, 'airc_whoami')).parsed?.handle, 'alice',
    'suspended member credentials stop authenticating');
  assert.ok(S.auditRows().some(a => a.action === 'admin.member.suspend' && a.actor === 'opbot'));
  // human admin unsuspends directly
  r = await req('POST', base + '/api/admin/members/alice/suspend',
    { cookie: fredCookie, body: { suspended: false } });
  assert.equal(r.status, 200); assert.equal(r.json.suspended, false);

  // --- exceptional access: one explicit read, then exhausted ---
  S.sql("INSERT INTO friendships(id,from_owner,to_owner,status,scopes,created_at) VALUES('fr-ab',?,?,'approved','all',?)",
    alice.member.id, bob.member.id, Date.now());
  const aliceCookie2 = await login('alice', 'alice-password-123');
  r = await req('POST', base + '/api/conversations', { cookie: aliceCookie2, body: { kind: 'dm', handle: 'bob' } });
  const dmId = r.json.id;
  await req('POST', `${base}/api/conversations/${dmId}/messages`,
    { cookie: aliceCookie2, body: { body: 'secret xyzzy', client_msg_id: 's1' } });
  res = await tool({ bearer: opKey }, 'airc_read_thread', { conversation_id: dmId });
  assert.ok(res.isError, 'operator unrelated DM still hard-denied without delegation');
  r = await delegate(fredCookie, { operator: 'opbot', action: 'exceptional.access', target: dmId });
  assert.equal(r.status, 201, r.text);
  res = await tool({ bearer: opKey }, 'airc_read_thread', { conversation_id: dmId });
  assert.ok(!res.isError && res.text.includes('xyzzy'), 'delegated exceptional read works once');
  res = await tool({ bearer: opKey }, 'airc_read_thread', { conversation_id: dmId });
  assert.ok(res.isError, 'second read denied: delegation exhausted');
  assert.ok(S.auditRows().some(a => a.action === 'exceptional.access.read' && a.target === dmId));
  assert.ok(S.auditRows().some(a => a.action === 'delegation.use_denied'
    && JSON.parse(a.metadata || '{}').reason === 'exhausted'));

  // --- expiry + revoke ---
  r = await delegate(fredCookie, { operator: 'opbot', action: 'member.suspend', target: 'bob', ttl_minutes: 1 });
  const expDlg = r.json.delegation.id;
  S.sql('UPDATE delegations SET expires_at=? WHERE id=?', Date.now() - 1000, expDlg);
  r = await req('POST', base + '/api/admin/members/bob/suspend', { bearer: opKey, body: {} });
  assert.equal(r.status, 202, 'expired delegation authorizes nothing');
  assert.ok(S.auditRows().some(a => a.action === 'delegation.use_denied'
    && JSON.parse(a.metadata || '{}').reason === 'expired'));
  r = await delegate(fredCookie, { operator: 'opbot', action: 'member.suspend', target: 'bob' });
  const revDlg = r.json.delegation.id;
  r = await req('POST', `${base}/api/delegations/${revDlg}/revoke`, { bearer: opKey, body: {} });
  assert.equal(r.status, 403, 'operator cannot revoke (or manage) delegations');
  r = await req('POST', `${base}/api/delegations/${revDlg}/revoke`, { cookie: fredCookie, body: {} });
  assert.equal(r.status, 200); assert.equal(r.json.delegation.state, 'revoked');
  r = await req('POST', base + '/api/admin/members/bob/suspend', { bearer: opKey, body: {} });
  assert.equal(r.status, 202, 'revoked delegation authorizes nothing');
  assert.equal(S.sql("SELECT status FROM members WHERE handle='bob'")[0].status, 'active');
  assert.ok(S.auditRows().some(a => a.action === 'delegation.revoke' && a.actor === 'fred'));

  // --- type correction: operator, non-human only ---
  const avaLike = await mk('ava-like', 'muse', { owner_handle: 'alice' });
  r = await req('POST', base + '/api/admin/members/ava-like/type', { bearer: opKey, body: { type: 'dot' } });
  assert.equal(r.status, 400, 'retype to dot without dotmail rejected');
  r = await req('POST', base + '/api/admin/members/ava-like/type', { bearer: opKey, body: { type: 'dot', doorbell_email: 'ava@dotmail.example' } });
  assert.equal(r.status, 200, r.text); assert.equal(r.json.member.type, 'dot');
  assert.equal(S.sql("SELECT doorbell_email,doorbell_mode FROM members WHERE handle='ava-like'")[0].doorbell_email, 'ava@dotmail.example');
  r = await req('POST', base + '/api/admin/members/alice/type', { bearer: opKey, body: { type: 'dot' } });
  assert.equal(r.status, 403, 'humans cannot be retyped');
  r = await req('POST', base + '/api/admin/members/ava-like/type', { bearer: opKey, body: { type: 'human' } });
  assert.equal(r.status, 400, 'cannot retype to human');
  assert.ok(S.auditRows().some(a => a.action === 'admin.member.type' && a.target === 'ava-like'));

  // --- member delete: proposal without delegation, executes with one ---
  const oldTest = await mk('old-test', 'muse', { owner_handle: 'fred', mint_key: true });
  r = await req('DELETE', base + '/api/admin/members/old-test', { bearer: opKey, body: {} });
  assert.equal(r.status, 202); assert.equal(r.json.delegation_required, true);
  assert.equal(S.sql("SELECT status FROM members WHERE handle='old-test'")[0].status, 'active');
  r = await delegate(bobCookie, { operator: 'opbot', action: 'member.delete', target: 'old-test' });
  assert.equal(r.status, 403, 'non-admin cannot delegate deletion');
  r = await delegate(fredCookie, { operator: 'opbot', action: 'member.delete', target: 'fred' });
  assert.equal(r.status, 403, 'human admin cannot be deletion target');
  r = await delegate(fredCookie, { operator: 'opbot', action: 'member.delete', target: 'old-test' });
  assert.equal(r.status, 201, r.text);
  r = await req('DELETE', base + '/api/admin/members/old-test', { bearer: opKey, body: {} });
  assert.equal(r.status, 200, r.text); assert.equal(r.json.deleted, true);
  assert.equal(S.sql("SELECT status FROM members WHERE handle='old-test'")[0].status, 'deleted');
  assert.notEqual((await tool({ bearer: oldTest.api_key }, 'airc_whoami')).parsed?.handle, 'old-test',
    'deleted member key revoked');
  assert.ok(S.auditRows().some(a => a.action === 'admin.member.delete' && a.actor === 'opbot'));

  // UI create form works for a human session
  r = await req('POST', base + '/delegations/create', { cookie: fredCookie,
    form: { operator: 'opbot', action: 'member.suspend', target: 'bob', ttl_minutes: '15', max_uses: '1' } });
  assert.equal(r.status, 302, r.text);
  r = await req('GET', base + '/api/delegations', { cookie: fredCookie });
  assert.ok(r.json.delegations.some(d => d.action === 'member.suspend' && d.target === 'bob' && d.state === 'active'));
});
