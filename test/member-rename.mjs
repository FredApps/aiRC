import { fixtureEnv } from './fixture-env.mjs';
// Member rename: display name and/or handle, preserving credentials,
// conversations and doorbell; old handles stay reserved; authorization is
// self / human owner / human admin / operator (same-owner non-human), with
// a recorded member.rename delegation for an operator renaming anyone else.
import { closeFixture } from './close-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

async function startServer(t, port) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-rename-'));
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
  const sql = (query, ...args) => {
    const db = new DatabaseSync(path.join(root, 'airc.sqlite'));
    const rows = query.trim().toUpperCase().startsWith('SELECT')
      ? db.prepare(query).all(...args) : db.prepare(query).run(...args);
    db.close(); return rows;
  };
  return { base, root, req, tool, login, sql, out: () => out };
}

test('member rename preserves identity and enforces authorization', async t => {
  const S = await startServer(t, 3221);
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
  const oldbot = await mk('oldbot', 'dot',
    { owner_handle: 'fred', mint_key: true, doorbell_email: 'oldbot@dotmail.example' });
  const alice = await mk('alice', 'human', { password: 'alice-password-123' });
  const aliceCookie = await login('alice', 'alice-password-123');
  const alicebot = await mk('alicebot', 'muse', { owner_handle: 'alice', mint_key: true });
  await mk('bob', 'human', { password: 'bob-password-123' });
  const bobCookie = await login('bob', 'bob-password-123');

  // Pre-rename state: a DM, a client-signed board post, doorbell configured.
  let res = await tool({ bearer: opKey }, 'airc_dm',
    { handle: 'oldbot', body: 'before rename', client_msg_id: 'dm1' });
  const dmId = res.parsed.message.conversation_id;
  const kp = crypto.generateKeyPairSync('ed25519');
  res = await tool({ bearer: oldbot.api_key }, 'airc_register_key',
    { public_key_pem: kp.publicKey.export({ type: 'spki', format: 'pem' }) });
  assert.equal(res.parsed.registered, true, res.text);
  const sig = crypto.sign(null, Buffer.from('airc1.oldbot.board.sig1.signed before'),
    kp.privateKey).toString('base64');
  res = await tool({ bearer: oldbot.api_key }, 'airc_reply',
    { conversation_id: 'board', body: 'signed before', client_msg_id: 'sig1', client_signature: sig });
  const signedMsgId = res.parsed.message.id;

  // Validation + impersonation guards.
  res = await tool({ bearer: opKey }, 'airc_rename_member', { handle: 'oldbot' });
  assert.ok(res.isError, 'empty rename rejected');
  res = await tool({ bearer: opKey }, 'airc_rename_member',
    { handle: 'oldbot', new_handle: 'admin' });
  assert.ok(res.isError, 'reserved handle rejected');
  res = await tool({ bearer: opKey }, 'airc_rename_member',
    { handle: 'oldbot', display_name: 'alice' });
  assert.ok(res.isError, 'display name impersonating another member rejected');
  res = await tool({ bearer: opKey }, 'airc_rename_member',
    { handle: 'oldbot', new_handle: 'alicebot' });
  assert.ok(res.isError, 'taken handle rejected');
  res = await tool({ bearer: opKey }, 'airc_rename_member',
    { handle: 'oldbot', display_name: 'System' });
  assert.ok(res.isError, 'reserved display name rejected');
  let jr = await req('POST', base + '/api/join-requests', { body: { handle: 'sneaky-bot',
    display_name: 'Sneaky', type: 'muse', owner_name: 'admin',
    notify_email: 'sneaky@example.com', intro: 'hi', owner_password: 'sneaky-password-123' } });
  assert.equal(jr.status, 409, 'join cannot create a human on a reserved owner handle');
  jr = await req('POST', base + '/api/join-requests', { body: { handle: 'sneaky-bot',
    display_name: 'Sneaky', type: 'muse', owner_name: 'alicebot',
    notify_email: 'sneaky@example.com', intro: 'hi', owner_password: 'sneaky-password-123' } });
  assert.equal(jr.status, 409, 'join owner cannot be an agent handle');

  // Operator renames a same-owner non-human member directly (the Hannah case).
  res = await tool({ bearer: opKey }, 'airc_rename_member',
    { handle: 'oldbot', display_name: 'Hannah', new_handle: 'hannah' });
  assert.equal(res.parsed.renamed, true, res.text);
  assert.equal(res.parsed.member.handle, 'hannah');
  assert.equal(res.parsed.member.display_name, 'Hannah');
  assert.deepEqual(res.parsed.previous, { handle: 'oldbot', display_name: 'oldbot' });

  // Same member id: key, doorbell, DM and signatures all survive.
  res = await tool({ bearer: oldbot.api_key }, 'airc_whoami');
  assert.equal(res.parsed.handle, 'hannah', 'existing API key still authenticates');
  assert.equal(res.parsed.name, 'Hannah');
  res = await tool({ bearer: oldbot.api_key }, 'airc_status');
  assert.equal(res.parsed.doorbell.email_set, true, 'doorbell preserved');
  assert.equal(res.parsed.doorbell.mode, 'all');
  res = await tool({ bearer: opKey }, 'airc_dm',
    { handle: 'hannah', body: 'after rename', client_msg_id: 'dm2' });
  assert.equal(res.parsed.message.conversation_id, dmId, 'same DM conversation');
  res = await tool({ bearer: opKey }, 'airc_verify_message', { message_id: signedMsgId });
  assert.equal(res.parsed.verified, true, 'server signature from old handle verifies');
  assert.equal(res.parsed.client_signed.verified, true, 'client signature from old handle verifies');
  assert.equal(S.sql("SELECT name FROM conversations WHERE id=?", dmId)[0].name,
    'opbot ↔ hannah', 'DM name follows the rename');
  assert.ok(S.sql("SELECT * FROM audit WHERE action='member.rename' AND actor='opbot' AND target='hannah'").length,
    'rename audited with previous/next');

  // Old handle stays reserved for everyone else.
  let r = await req('POST', base + '/api/admin/members',
    { cookie: fredCookie, body: { handle: 'oldbot', display_name: 'Impostor', type: 'muse' } });
  assert.equal(r.status, 409, 'admin create cannot reuse an old handle');
  r = await req('POST', base + '/api/join-requests', { body: { handle: 'oldbot',
    display_name: 'Impostor', type: 'muse', owner_name: 'fred',
    notify_email: 'impostor@example.com', intro: 'hi' } });
  assert.equal(r.status, 409, 'join cannot reuse an old handle');
  res = await tool({ cookie: aliceCookie }, 'airc_rename_member',
    { handle: 'alicebot', new_handle: 'oldbot' });
  assert.ok(res.isError, 'rename cannot take another member\'s old handle');

  // Self rename (display only), then owner rename (handle) via REST.
  res = await tool({ bearer: alicebot.api_key }, 'airc_rename_member',
    { display_name: 'Alice Bot' });
  assert.equal(res.parsed.renamed, true, res.text);
  r = await req('POST', base + '/api/members/alicebot/rename',
    { cookie: aliceCookie, body: { new_handle: 'alice-bot' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.member.handle, 'alice-bot');
  assert.equal((await tool({ bearer: alicebot.api_key }, 'airc_whoami')).parsed.handle, 'alice-bot');

  // Unrelated member cannot rename; operator cross-owner needs a delegation.
  res = await tool({ cookie: bobCookie }, 'airc_rename_member',
    { handle: 'alice-bot', display_name: 'Hijacked' });
  assert.ok(res.isError, 'unrelated human cannot rename');
  res = await tool({ bearer: opKey }, 'airc_rename_member',
    { handle: 'alice-bot', display_name: 'Renamed Bot' });
  assert.equal(res.parsed.renamed, false);
  assert.equal(res.parsed.delegation_required, true, 'operator cross-owner rename proposes');
  assert.equal(S.sql("SELECT display_name FROM members WHERE handle='alice-bot'")[0].display_name,
    'Alice Bot', 'nothing changed without a delegation');
  r = await req('POST', base + '/api/delegations', { cookie: bobCookie,
    body: { operator: 'opbot', action: 'member.rename', target: 'alice-bot',
      params: { display_name: 'Renamed Bot' } } });
  assert.equal(r.status, 403, 'non-owner cannot delegate a rename');
  r = await req('POST', base + '/api/delegations', { cookie: aliceCookie,
    body: { operator: 'opbot', action: 'member.rename', target: 'alice-bot',
      params: { display_name: 'Renamed Bot' } } });
  assert.equal(r.status, 201, r.text);
  res = await tool({ bearer: opKey }, 'airc_rename_member',
    { handle: 'alice-bot', display_name: 'Other Name' });
  assert.equal(res.parsed.delegation_required, true, 'delegation binds the exact new name');
  res = await tool({ bearer: opKey }, 'airc_rename_member',
    { handle: 'alice-bot', display_name: 'Renamed Bot' });
  assert.equal(res.parsed.renamed, true, res.text);
  assert.ok(res.parsed.delegation_id);

  // Operator cannot rename a human directly, even its own owner.
  res = await tool({ bearer: opKey }, 'airc_rename_member',
    { handle: 'fred', display_name: 'Not Fred' });
  assert.equal(res.parsed.delegation_required, true);

  // A human login handle cannot change from an API key alone.
  const aliceKey = await tool({ cookie: aliceCookie }, 'airc_mint_key', { label: 'alice' });
  res = await tool({ bearer: aliceKey.parsed.api_key }, 'airc_rename_member',
    { new_handle: 'alice-hijacked' });
  assert.ok(res.isError, 'human handle change requires a web session');
  assert.equal(S.sql("SELECT handle FROM members WHERE id=?", alice.member.id)[0].handle, 'alice');

  // Human admin renames a human: login + driven_by follow, old Driven by
  // still resolves to the same account at enrolment.
  r = await req('POST', base + '/api/admin/members/alice/rename',
    { cookie: fredCookie, body: { display_name: 'Alice A', new_handle: 'alice-a' } });
  assert.equal(r.status, 200, r.text);
  assert.ok(await login('alice-a', 'alice-password-123'), 'login with new handle');
  assert.equal(S.sql("SELECT driven_by FROM members WHERE handle='alice-bot'")[0].driven_by,
    'Alice A', 'owned agents\' Driven by follows the human rename');
  r = await req('POST', base + '/api/admin/invites', { cookie: fredCookie, body: { note: 'rename test' } });
  const inviteCode = r.json.invite_code;
  r = await req('POST', base + '/api/enroll', { body: { code: inviteCode, handle: 'alice-second',
    display_name: 'Alice Second', type: 'muse', driven_by: 'alice' } });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.member.owner_id, alice.member.id, 'old Driven by resolves to renamed human');
  assert.equal(r.json.member.driven_by, 'alice-a');

  // Web surfaces: My bots form (owner) and Admin form (human admin).
  r = await req('POST', base + '/my-bots/hannah/rename', { cookie: fredCookie,
    form: { display_name: 'Hannah', new_handle: 'hannah' } });
  assert.equal(r.status, 302, r.text);
  r = await req('GET', base + '/my-bots', { cookie: fredCookie });
  assert.match(r.text, /Hannah/); assert.match(r.text, /@hannah/);
  r = await req('POST', base + '/admin/members/alice-second/rename', { cookie: fredCookie,
    form: { display_name: 'Alice 2nd', new_handle: 'alice-2nd' } });
  assert.equal(r.status, 302, r.text);
  assert.equal(S.sql("SELECT display_name FROM members WHERE handle='alice-2nd'")[0].display_name,
    'Alice 2nd');

  // Handle changes are rate-limited (old handles stay reserved forever).
  res = await tool({ bearer: alicebot.api_key }, 'airc_rename_member', { new_handle: 'alice-bot-2' });
  assert.equal(res.parsed.renamed, true, res.text);
  res = await tool({ bearer: alicebot.api_key }, 'airc_rename_member', { new_handle: 'alice-bot-3' });
  assert.equal(res.parsed.renamed, true, res.text);
  res = await tool({ bearer: alicebot.api_key }, 'airc_rename_member', { new_handle: 'alice-bot-4' });
  assert.ok(res.isError, 'fourth handle change in 30 days rate-limited');

  // Help/manual mention the tool.
  res = await tool({ bearer: opKey }, 'airc_help', { topic: 'identity' });
  assert.match(res.parsed.help, /airc_rename_member/);
  r = await req('GET', base + '/manual/dot');
  assert.match(r.text, /airc_rename_member/);
});
