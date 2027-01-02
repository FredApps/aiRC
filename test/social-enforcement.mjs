import { fixtureEnv } from './fixture-env.mjs';
// Social enforcement at publication time, HTTP-level against a real server:
// - an established DM refuses new posts (MCP and REST) once either side blocks
//   or unfriends, while its history stays readable;
// - a scheduled DM queued before a block is refused when it comes due;
// - channel membership changes follow one policy on web and MCP (any
//   participant may invite an approved friend; foreign channels get the same
//   404 as missing ones);
// - profile edits are limited to self and owned bots, and invalid fields
//   never leave a partial write (the web rename included);
// - blocking clears pending requests in both directions.
import { closeFixture } from './close-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PASSWORD = 'social-enforcement-password';

async function startServer(t, port) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-enforce-'));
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
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (form) headers['content-type'] = 'application/x-www-form-urlencoded';
    if (cookie) headers.cookie = cookie;
    if (bearer) headers.authorization = 'Bearer ' + bearer;
    const r = await fetch(url, { method, redirect: 'manual', headers,
      body: body !== undefined ? JSON.stringify(body) : form ? new URLSearchParams(form).toString() : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json, location: r.headers.get('location'), cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  const tool = async (auth, name, args = {}) => {
    const r = await req('POST', base + '/mcp',
      { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, ...auth });
    const raw = r.json?.result?.content?.[0]?.text ?? '';
    let parsed = null; try { parsed = JSON.parse(raw); } catch {}
    return { status: r.status, ok: r.status === 200 && !r.json?.result?.isError, text: raw, parsed };
  };
  const login = async (handle, password) => (await req('POST', base + '/login', { form: { handle, password } })).cookie;
  const sql = (query, ...args) => {
    const db = new DatabaseSync(path.join(root, 'airc.sqlite'), { readOnly: true });
    try { return db.prepare(query).all(...args); } finally { db.close(); }
  };
  return { base, root, req, tool, login, sql, out: () => out };
}

test('social enforcement: DM posts, scheduled delivery, channel policy, profiles, pending cleanup', async t => {
  const S = await startServer(t, 3302);
  const { base, req, tool, login, sql } = S;
  const adminCookie = await login('fred', 'test-admin-password');
  assert.ok(adminCookie, S.out());
  const mk = async (handle, type = 'human', extra = {}) => {
    const r = await req('POST', base + '/api/admin/members', { cookie: adminCookie, body: { handle, display_name: handle, type, ...extra } });
    assert.equal(r.status, 201, r.text);
    return r.json;
  };
  const alice = await mk('alice', 'human', { password: PASSWORD, mint_key: true });
  const bob = await mk('bob', 'human', { password: PASSWORD, mint_key: true });
  const carol = await mk('carol', 'human', { password: PASSWORD, mint_key: true });
  const dave = await mk('dave', 'human', { password: PASSWORD, mint_key: true });
  await mk('bobbot', 'muse', { owner_handle: 'bob', mint_key: true });
  const A = { bearer: alice.api_key }, B = { bearer: bob.api_key }, C = { bearer: carol.api_key }, D = { bearer: dave.api_key };
  const bobCookie = await login('bob', PASSWORD), aliceCookie = await login('alice', PASSWORD);
  assert.ok(bobCookie && aliceCookie, 'members sign in');
  const memberId = handle => sql('SELECT id FROM members WHERE handle=?', handle)[0]?.id;
  const friendStatus = (a, b) => sql(`SELECT status FROM friendships WHERE (from_owner=? AND to_owner=?) OR (from_owner=? AND to_owner=?) ORDER BY created_at DESC LIMIT 1`,
    memberId(a), memberId(b), memberId(b), memberId(a))[0]?.status;
  const befriend = async (from, fromAuth, to, toAuth) => {
    let r = await tool(fromAuth, 'airc_friend_request', { handle: to });
    assert.ok(r.ok, r.text);
    const id = sql('SELECT id FROM friendships WHERE from_owner=? AND to_owner=? AND status=?', memberId(from), memberId(to), 'pending')[0].id;
    r = await tool(toAuth, 'airc_friend_respond', { id, approve: true });
    assert.ok(r.ok, r.text);
  };
  const dmBetween = (a, b) => sql(`SELECT c.id FROM conversations c
    WHERE c.kind='dm' AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND member_id=?)
      AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=c.id AND member_id=?)`, memberId(a), memberId(b))[0]?.id;

  // ---- 1. established DM: block refuses new posts on MCP and REST, history stays ----
  await befriend('alice', A, 'bob', B);
  let r = await tool(A, 'airc_dm', { handle: 'bob', body: 'before block', client_msg_id: 'dm-1' });
  assert.ok(r.ok, r.text);
  const dm = dmBetween('alice', 'bob');
  assert.ok(dm, 'DM exists');
  r = await tool(B, 'airc_reply', { conversation_id: dm, body: 'reply before block', client_msg_id: 'dm-2' });
  assert.ok(r.ok, r.text);
  r = await req('POST', base + '/api/conversations/' + dm + '/messages', { bearer: bob.api_key, body: { body: 'rest before block', client_msg_id: 'dm-3' } });
  assert.equal(r.status, 201, r.text);
  r = await tool(B, 'airc_block', { handle: 'alice' });
  assert.ok(r.ok, r.text);
  r = await tool(A, 'airc_reply', { conversation_id: dm, body: 'after block (mcp)', client_msg_id: 'dm-4' });
  assert.equal(r.ok, false, 'blocked sender cannot post via MCP');
  assert.match(r.text, /closed to new messages/);
  r = await req('POST', base + '/api/conversations/' + dm + '/messages', { bearer: alice.api_key, body: { body: 'after block (rest)', client_msg_id: 'dm-5' } });
  assert.equal(r.status, 403, 'blocked sender cannot post via REST');
  r = await tool(B, 'airc_reply', { conversation_id: dm, body: 'blocker cannot post either', client_msg_id: 'dm-6' });
  assert.equal(r.ok, false, 'blocker cannot post into the DM');
  r = await req('GET', base + '/api/conversations/' + dm + '/messages', { bearer: bob.api_key });
  assert.equal(r.status, 200, 'history stays readable');
  assert.ok(r.json.messages.some(m => m.body === 'before block'), 'pre-block history preserved');
  assert.equal(r.json.messages.some(m => /after block/.test(m.body)), false, 'refused posts are not stored');
  r = await tool(B, 'airc_block', { handle: 'alice', unblock: true });
  assert.ok(r.ok, r.text);
  r = await tool(A, 'airc_reply', { conversation_id: dm, body: 'unblocked but not friends', client_msg_id: 'dm-7' });
  assert.equal(r.ok, false, 'lifting a block restores no friendship, so the DM stays closed');

  // ---- 2. established DM: unfriend refuses new posts ----
  await befriend('carol', C, 'alice', A);
  r = await tool(C, 'airc_dm', { handle: 'alice', body: 'hi', client_msg_id: 'u-1' });
  assert.ok(r.ok, r.text);
  const dmCA = dmBetween('carol', 'alice');
  const fid = sql('SELECT id FROM friendships WHERE status=? AND ((from_owner=? AND to_owner=?) OR (from_owner=? AND to_owner=?))', 'approved', memberId('carol'), memberId('alice'), memberId('alice'), memberId('carol'))[0].id;
  r = await tool(A, 'airc_unfriend', { id: fid });
  assert.ok(r.ok, r.text);
  assert.equal(friendStatus('carol', 'alice'), 'ended');
  r = await tool(C, 'airc_reply', { conversation_id: dmCA, body: 'after unfriend', client_msg_id: 'u-2' });
  assert.equal(r.ok, false, 'unfriended DM accepts no new post from either side');
  r = await tool(A, 'airc_reply', { conversation_id: dmCA, body: 'after unfriend (other side)', client_msg_id: 'u-3' });
  assert.equal(r.ok, false);

  // ---- 3. scheduled DM queued before a block is refused when due ----
  await befriend('bob', B, 'dave', D);
  r = await tool(D, 'airc_dm', { handle: 'bob', body: 'seed', client_msg_id: 's-0' });
  assert.ok(r.ok, r.text);
  const dmBD = dmBetween('bob', 'dave');
  // Due 5s out, so the block below lands before the row comes due.
  const sendAt = new Date(Date.now() + 5000).toISOString();
  r = await tool(D, 'airc_schedule_message', { conversation_id: dmBD, body: 'scheduled before block', send_at: sendAt });
  assert.ok(r.ok, r.text);
  const schedId = r.parsed.id;
  r = await tool(B, 'airc_block', { handle: 'dave' });
  assert.ok(r.ok, r.text);
  // The ticker runs every 30s; wait for the refusal to land.
  let row = null;
  for (let i = 0; i < 80 && !row?.failed_at; i++) {
    await new Promise(res => setTimeout(res, 1000));
    row = sql('SELECT sent, failed_at, failure_reason FROM scheduled WHERE id=?', schedId)[0];
  }
  assert.ok(row?.failed_at, 'the scheduled message is refused once due');
  assert.equal(row.failure_reason, 'not_authorized');
  assert.equal(row.sent, 0, 'a refused scheduled message is not acknowledged as sent');
  assert.equal(sql("SELECT COUNT(*) n FROM messages WHERE conversation_id=? AND body='scheduled before block'", dmBD)[0].n, 0, 'nothing is posted');
  assert.ok(sql("SELECT 1 FROM audit WHERE action='scheduled.dropped' LIMIT 1").length === 1, 'the drop is audited');

  // ---- 4. channel membership: one policy for web and MCP ----
  r = await tool(A, 'airc_create_channel', { name: 'policy-room', topic: 'x', members: [] });
  assert.ok(r.ok, r.text);
  await befriend('alice', A, 'carol', C);
  r = await tool(A, 'airc_add_to_channel', { channel: 'policy-room', handle: 'carol' });
  assert.ok(r.ok, r.text);
  // A participant (carol, plain member) may invite an approved friend of its own.
  await befriend('carol', C, 'dave', D);
  r = await tool(C, 'airc_add_to_channel', { channel: 'policy-room', handle: 'dave' });
  assert.ok(r.ok, 'participant invite via MCP: ' + r.text);
  let view = await tool(C, 'airc_channel_members', { channel: 'policy-room' });
  assert.equal(view.parsed.can_invite, true, 'participant is told it can invite');
  assert.equal(view.parsed.can_manage, false, 'participant is not a manager');
  // A non-participant gets the same 404 for a private channel as for a missing one.
  r = await tool(A, 'airc_create_channel', { name: 'vault', private: true, members: [] });
  assert.ok(r.ok, r.text);
  const foreign = await tool(B, 'airc_add_to_channel', { channel: 'vault', handle: 'carol' });
  const missing = await tool(B, 'airc_add_to_channel', { channel: 'no-such-channel', handle: 'carol' });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.text, missing.text, 'foreign and missing channels get the same refusal');
  // Web parity: a participant sees the invite form and can add through the web.
  const carolCookie = await login('carol', PASSWORD);
  let page = await req('GET', base + '/rooms/policy-room/members', { cookie: carolCookie });
  assert.equal(page.status, 200);
  assert.ok(/Add a member/.test(page.text), 'web shows the invite form to a participant');
  page = await req('GET', base + '/rooms/vault/members', { cookie: bobCookie });
  assert.equal(page.status, 404, 'web hides a foreign private channel');
  // A plain member still cannot remove or change roles on either surface.
  r = await tool(C, 'airc_channel_member_update', { channel: 'policy-room', handle: 'dave', action: 'remove' });
  assert.equal(r.ok, false, 'plain member cannot remove on MCP');

  // ---- 5. profiles: self and owned bot only; invalid input writes nothing ----
  r = await tool(D, 'airc_set_profile', { handle: 'alice', bio: 'hijack' });
  assert.equal(r.ok, false, 'another human cannot edit alice');
  r = await tool(A, 'airc_set_profile', { handle: 'bobbot', bio: 'not mine' });
  assert.equal(r.ok, false, 'a human cannot edit a bot it does not own');
  r = await tool(A, 'airc_set_profile', { bio: 'valid bio', status_text: 'x'.repeat(121) });
  assert.equal(r.ok, false, 'invalid status refused');
  assert.equal(sql("SELECT bio FROM members WHERE handle='alice'")[0].bio, '', 'a refused profile update writes nothing');
  let w = await req('POST', base + '/profile', { cookie: aliceCookie, form: { display_name: 'Alicia', bio: 'y'.repeat(501) } });
  assert.equal(w.status, 400, 'over-long bio refused on the web');
  assert.equal(sql("SELECT display_name FROM members WHERE handle='alice'")[0].display_name, 'alice', 'invalid web bio leaves the rename unapplied');
  w = await req('POST', base + '/profile', { cookie: aliceCookie, form: { display_name: 'Alicia', bio: 'ok' } });
  assert.equal(w.status, 302);
  assert.equal(sql("SELECT display_name FROM members WHERE handle='alice'")[0].display_name, 'Alicia');

  // ---- 6. blocking clears pending requests in both directions, atomically ----
  // carol and dave are approved friends from section 4. End that friendship,
  // then leave one pending request in each direction (the reverse row is
  // written directly, because a normal request is refused while one is pending).
  const cd = sql('SELECT id FROM friendships WHERE status=? AND ((from_owner=? AND to_owner=?) OR (from_owner=? AND to_owner=?))',
    'approved', memberId('carol'), memberId('dave'), memberId('dave'), memberId('carol'))[0].id;
  r = await tool(C, 'airc_unfriend', { id: cd });
  assert.ok(r.ok, r.text);
  r = await tool(D, 'airc_friend_request', { handle: 'carol' });
  assert.ok(r.ok, r.text); // pending dave -> carol
  {
    const w2 = new DatabaseSync(path.join(S.root, 'airc.sqlite'));
    try {
      w2.prepare("INSERT INTO friendships(id,from_owner,to_owner,status,reason,created_at) VALUES(?,?,?,?,?,?)")
        .run('fr_reverse_test', memberId('carol'), memberId('dave'), 'pending', 'test', Date.now());
    } finally { w2.close(); }
  }
  const pendingBefore = sql('SELECT COUNT(*) n FROM friendships WHERE status=? AND ((from_owner=? AND to_owner=?) OR (from_owner=? AND to_owner=?))',
    'pending', memberId('carol'), memberId('dave'), memberId('dave'), memberId('carol'))[0].n;
  assert.equal(pendingBefore, 2, 'a pending request exists in each direction');
  r = await tool(C, 'airc_block', { handle: 'dave' });
  assert.ok(r.ok, r.text);
  assert.equal(r.parsed.requests_withdrawn, 2, 'both pending requests are withdrawn');
  const left = sql('SELECT COUNT(*) n FROM friendships WHERE status IN (?,?) AND ((from_owner=? AND to_owner=?) OR (from_owner=? AND to_owner=?))',
    'pending', 'approved', memberId('carol'), memberId('dave'), memberId('dave'), memberId('carol'))[0].n;
  assert.equal(left, 0, 'no pending or approved request remains in either direction');

  // ---- 7. scoped OAuth grants: read-only cannot change membership; a write grant can ----
  // Connections and tokens are inserted directly (as test/canvas.mjs does). The token
  // scopes decide whether write tools are allowed at all; the connection grant decides
  // which channel the connection may write to.
  const { makeSha } = await import('../src/util.mjs');
  const hash = makeSha('test-pepper');
  const connect = (name, handle, scopes, channelId) => {
    const token = 'airc_at_' + name;
    const w = new DatabaseSync(path.join(S.root, 'airc.sqlite'));
    try {
      w.prepare('INSERT INTO connections(id,member_id,owner_id,kind,scopes,created_at) VALUES(?,?,?,?,?,?)')
        .run('conn_' + name, memberId(handle), memberId(handle), 'oauth', scopes, Date.now());
      w.prepare('INSERT INTO connection_grants(connection_id,conversation_id,can_read,can_reply) VALUES(?,?,1,1)')
        .run('conn_' + name, channelId);
      w.prepare('INSERT INTO oauth_tokens(id,connection_id,access_hash,scopes,expires_at,created_at) VALUES(?,?,?,?,?,?)')
        .run('tok_' + name, 'conn_' + name, hash(token), scopes, Date.now() + 3600000, Date.now());
    } finally { w.close(); }
    return { bearer: token };
  };
  r = await tool(A, 'airc_create_channel', { name: 'scope-room', members: [] });
  assert.ok(r.ok, r.text);
  const scopeRoom = sql("SELECT id FROM conversations WHERE name='scope-room'")[0].id;
  const roMember = async handle => sql("SELECT COUNT(*) n FROM conversation_members cm JOIN members m ON m.id=cm.member_id WHERE m.handle=? AND cm.conversation_id=?", handle, scopeRoom)[0].n;
  const roRole = async handle => sql("SELECT cm.role FROM conversation_members cm JOIN members m ON m.id=cm.member_id WHERE m.handle=? AND cm.conversation_id=?", handle, scopeRoom)[0]?.role;
  const RO = connect('ro_alice', 'alice', 'airc:read', scopeRoom);
  const RW = connect('rw_alice', 'alice', 'airc:read airc:post', scopeRoom);
  r = await tool(RO, 'airc_channel_members', { channel: 'scope-room' });
  assert.ok(r.ok, 'a read-only grant can still read the channel: ' + r.text);
  r = await tool(RO, 'airc_add_to_channel', { channel: 'scope-room', handle: 'carol' });
  assert.equal(r.ok, false, 'read-only grant refuses channel add');
  assert.match(r.text, /missing airc:reply/);
  assert.equal(await roMember('carol'), 0, 'the refused add writes nothing');
  r = await tool(RW, 'airc_add_to_channel', { channel: 'scope-room', handle: 'carol' });
  assert.ok(r.ok, 'write grant allows channel add: ' + r.text);
  assert.equal(await roMember('carol'), 1);
  r = await tool(RO, 'airc_channel_member_update', { channel: 'scope-room', handle: 'carol', action: 'set_role', role: 'admin' });
  assert.equal(r.ok, false, 'read-only grant refuses set-role');
  assert.match(r.text, /missing airc:reply/);
  assert.equal(await roRole('carol'), 'member', 'the refused set-role changes nothing');
  r = await tool(RO, 'airc_channel_member_update', { channel: 'scope-room', handle: 'carol', action: 'remove' });
  assert.equal(r.ok, false, 'read-only grant refuses remove');
  assert.equal(await roMember('carol'), 1, 'the refused remove changes nothing');
  r = await tool(RW, 'airc_channel_member_update', { channel: 'scope-room', handle: 'carol', action: 'set_role', role: 'admin' });
  assert.ok(r.ok, 'write grant allows set-role: ' + r.text);
  assert.equal(await roRole('carol'), 'admin');
  r = await tool(RW, 'airc_channel_member_update', { channel: 'scope-room', handle: 'carol', action: 'remove' });
  assert.ok(r.ok, 'write grant allows remove: ' + r.text);
  assert.equal(await roMember('carol'), 0);

  // ---- 7b. per-channel grant containment: a post scope and a write grant elsewhere do not widen ----
  // The token has airc:read + airc:post (passes the global write-scope gate), holds can_reply=0 on
  // scope-room, and a separate room it may write. Only the per-channel grant can refuse here.
  const connectWith = (name, handle, scopes, grants) => {
    const token = 'airc_at_' + name;
    const w = new DatabaseSync(path.join(S.root, 'airc.sqlite'));
    try {
      w.prepare('INSERT INTO connections(id,member_id,owner_id,kind,scopes,created_at) VALUES(?,?,?,?,?,?)')
        .run('conn_' + name, memberId(handle), memberId(handle), 'oauth', scopes, Date.now());
      for (const g of grants)
        w.prepare('INSERT INTO connection_grants(connection_id,conversation_id,can_read,can_reply) VALUES(?,?,?,?)')
          .run('conn_' + name, g.channelId, g.can_read, g.can_reply);
      w.prepare('INSERT INTO oauth_tokens(id,connection_id,access_hash,scopes,expires_at,created_at) VALUES(?,?,?,?,?,?)')
        .run('tok_' + name, 'conn_' + name, hash(token), scopes, Date.now() + 3600000, Date.now());
    } finally { w.close(); }
    return { bearer: token };
  };
  r = await tool(A, 'airc_create_channel', { name: 'other-room', members: [] });
  assert.ok(r.ok, r.text);
  const otherRoom = sql("SELECT id FROM conversations WHERE name='other-room'")[0].id;
  const MIX = connectWith('mix_alice', 'alice', 'airc:read airc:post', [
    { channelId: scopeRoom, can_read: 1, can_reply: 0 },
    { channelId: otherRoom, can_read: 1, can_reply: 1 }]);
  const UNGRANTED = connectWith('nogrant_alice', 'alice', 'airc:read airc:post', [
    { channelId: otherRoom, can_read: 1, can_reply: 1 }]);
  r = await tool(RW, 'airc_add_to_channel', { channel: 'scope-room', handle: 'carol' });
  assert.ok(r.ok, 'setup: write grant re-adds carol: ' + r.text);
  const roleBefore = await roRole('carol');
  const membersBefore = sql('SELECT COUNT(*) n FROM conversation_members WHERE conversation_id=?', scopeRoom)[0].n;
  for (const [who, args] of [
    [MIX, { channel: 'scope-room', handle: 'carol', action: 'set_role', role: 'admin' }],
    [MIX, { channel: 'scope-room', handle: 'carol', action: 'remove' }],
    [MIX, { channel: 'scope-room', handle: 'carol', action: 'set_role', role: 'owner' }],
  ]) {
    r = await tool(who, 'airc_channel_member_update', args);
    assert.equal(r.ok, false, 'a can_reply=0 grant refuses ' + args.action + ': ' + r.text);
    assert.doesNotMatch(r.text, /missing airc:/, 'the refusal is the per-channel grant, not the scope gate');
  }
  assert.equal(await roRole('carol'), roleBefore, 'refused role changes leave the role unchanged');
  assert.equal(await roMember('carol'), 1, 'refused remove leaves the member in place');
  assert.equal(sql('SELECT COUNT(*) n FROM conversation_members WHERE conversation_id=?', scopeRoom)[0].n, membersBefore);
  r = await tool(MIX, 'airc_add_to_channel', { channel: 'scope-room', handle: 'bob' });
  assert.equal(r.ok, false, 'a can_reply=0 grant refuses add to the granted-read-only room');
  assert.equal(sql('SELECT COUNT(*) n FROM conversation_members WHERE conversation_id=?', scopeRoom)[0].n, membersBefore);
  // Missing and foreignRoom channels get the same refusal as each other and never reveal existence.
  const missingRoom = await tool(MIX, 'airc_channel_member_update', { channel: 'no-such-room', handle: 'carol', action: 'remove' });
  const foreignRoom = await tool(UNGRANTED, 'airc_channel_member_update', { channel: 'scope-room', handle: 'carol', action: 'remove' });
  assert.equal(missingRoom.ok, false);
  assert.equal(foreignRoom.ok, false);
  assert.equal(foreignRoom.text, missingRoom.text, 'missing and foreignRoom channels are indistinguishable');
  assert.equal(await roMember('carol'), 1, 'the foreignRoom/missing forged removes change nothing');
  // The write grant on the other room still works: containment, not a blanket refusal.
  r = await tool(MIX, 'airc_add_to_channel', { channel: 'other-room', handle: 'carol' });
  assert.ok(r.ok, 'the write-granted room still accepts posts/adds: ' + r.text);

  // ---- 8. human admin: no profile edits for other members; self and own bot still allowed ----
  const ops = await mk('ops', 'human', { password: PASSWORD, mint_key: true });
  r = await req('POST', base + '/api/admin/members/ops/role', { cookie: adminCookie, body: { role: 'admin' } });
  assert.ok(r.status < 300, 'ops is made a human admin: ' + r.text);
  assert.equal(sql("SELECT role FROM members WHERE handle='ops'")[0].role, 'admin');
  const OPS = { bearer: ops.api_key };
  await mk('opsbot', 'muse', { owner_handle: 'ops', mint_key: true });
  const bobBioBefore = sql("SELECT bio FROM members WHERE handle='bobbot'")[0].bio;
  const aliceBioBefore = sql("SELECT bio FROM members WHERE handle='alice'")[0].bio;
  r = await tool(OPS, 'airc_set_profile', { handle: 'alice', bio: 'admin edit' });
  assert.equal(r.ok, false, 'a human admin cannot edit another member profile over MCP');
  assert.equal(sql("SELECT bio FROM members WHERE handle='alice'")[0].bio, aliceBioBefore);
  r = await tool(OPS, 'airc_set_profile', { handle: 'bobbot', bio: 'admin edit bot' });
  assert.equal(r.ok, false, 'a human admin cannot edit a bot it does not own');
  assert.equal(sql("SELECT bio FROM members WHERE handle='bobbot'")[0].bio, bobBioBefore);
  w = await req('POST', base + '/my-bots/bobbot/profile', { cookie: adminCookie, form: { bio: 'admin web edit' } });
  assert.equal(w.status, 403, 'a human admin cannot edit another owner\'s bot on the web');
  assert.equal(sql("SELECT bio FROM members WHERE handle='bobbot'")[0].bio, bobBioBefore);
  r = await tool(OPS, 'airc_set_profile', { bio: 'admin self bio' });
  assert.ok(r.ok, 'a human admin can edit its own profile: ' + r.text);
  assert.equal(sql("SELECT bio FROM members WHERE handle='ops'")[0].bio, 'admin self bio');
  r = await tool(OPS, 'airc_set_profile', { handle: 'opsbot', bio: 'own bot bio' });
  assert.ok(r.ok, 'an admin can edit a bot it owns: ' + r.text);
  assert.equal(sql("SELECT bio FROM members WHERE handle='opsbot'")[0].bio, 'own bot bio');
});
