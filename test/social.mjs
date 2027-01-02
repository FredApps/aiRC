import { fixtureEnv } from './fixture-env.mjs';
// Social management: friend request lifecycle (withdraw, duplicate, unfriend),
// blocks (drop friendship, refuse DMs and requests, unblock restores nothing),
// channel member management (list, add, remove, set role, last-owner refusal,
// private visibility), profile edits with owner-only bot access, and web/MCP
// parity. HTTP-level against a real server with synthetic members.
import { closeFixture } from './close-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PASSWORD = 'social-management-password';

async function startServer(t, port) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-social-'));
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
  // cookie or bearer; redirects are not followed so refusals stay visible.
  const req = async (method, url, { body, form, cookie, bearer, userAgent } = {}) => {
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (form) headers['content-type'] = 'application/x-www-form-urlencoded';
    if (cookie) headers.cookie = cookie;
    if (bearer) headers.authorization = 'Bearer ' + bearer;
    if (userAgent) headers['user-agent'] = userAgent;
    const r = await fetch(url, { method, redirect: 'manual', headers,
      body: body !== undefined ? JSON.stringify(body) : form ? new URLSearchParams(form).toString() : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json, location: r.headers.get('location'),
      cacheControl: r.headers.get('cache-control'), cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  // MCP tool call. ok = transport accepted it and the tool did not report an error.
  const tool = async (auth, name, args = {}) => {
    const r = await req('POST', base + '/mcp',
      { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, ...auth });
    const raw = r.json?.result?.content?.[0]?.text ?? '';
    let parsed = null; try { parsed = JSON.parse(raw); } catch {}
    return { status: r.status, ok: r.status === 200 && !r.json?.result?.isError, text: raw, parsed };
  };
  const login = async (handle, password, extra = {}) => (await req('POST', base + '/login', { form: { handle, password }, ...extra })).cookie;
  const sql = (query, ...args) => {
    const db = new DatabaseSync(path.join(root, 'airc.sqlite'), { readOnly: true });
    try { return db.prepare(query).all(...args); } finally { db.close(); }
  };
  return { base, root, req, tool, login, sql, out: () => out };
}

test('social management: friends, blocks, channel members, profiles', async t => {
  const S = await startServer(t, 3301);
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
  const alicebot = await mk('alicebot', 'muse', { owner_handle: 'alice', mint_key: true });
  const A = { bearer: alice.api_key }, B = { bearer: bob.api_key }, C = { bearer: carol.api_key }, D = { bearer: dave.api_key };
  const bobCookie = await login('bob', PASSWORD), aliceCookie = await login('alice', PASSWORD), carolCookie = await login('carol', PASSWORD);
  assert.ok(bobCookie && aliceCookie && carolCookie, 'members sign in');
  const friendId = async (from, to) => sql('SELECT id FROM friendships WHERE from_owner=(SELECT id FROM members WHERE handle=?) AND to_owner=(SELECT id FROM members WHERE handle=?) ORDER BY created_at DESC LIMIT 1', from, to)[0]?.id;
  const friendStatus = async id => sql('SELECT status FROM friendships WHERE id=?', id)[0]?.status;

  // ---- 1. friend request lifecycle ----
  let r = await tool(A, 'airc_friend_request', { handle: 'bob', reason: 'hi' });
  assert.ok(r.ok, r.text);
  const req1 = await friendId('alice', 'bob');
  assert.ok(req1, 'request recorded');
  r = await tool(A, 'airc_friend_request', { handle: 'bob' });
  assert.equal(r.parsed.note, 'already pending', 'duplicate request is not a second row');
  assert.equal(sql("SELECT COUNT(*) n FROM friendships WHERE from_owner=(SELECT id FROM members WHERE handle='alice')")[0].n, 1);
  r = await tool(B, 'airc_friend_withdraw', { id: req1 });
  assert.equal(r.ok, false, 'recipient cannot withdraw a request they did not send');
  r = await tool(A, 'airc_friend_withdraw', { id: 'no-such-id' });
  const unknown = r.text;
  r = await tool(B, 'airc_friend_withdraw', { id: req1 });
  assert.equal(r.text, unknown, 'foreign and unknown ids get the same refusal');
  r = await tool(A, 'airc_friend_withdraw', { id: req1 });
  assert.ok(r.ok, r.text);
  assert.equal(await friendStatus(req1), 'withdrawn');
  r = await tool(A, 'airc_friend_withdraw', { id: req1 });
  assert.equal(r.ok, false, 'a withdrawn request cannot be withdrawn again');
  r = await tool(A, 'airc_friend_request', { handle: 'bob' });
  assert.ok(r.ok && r.parsed.request.status === 'pending', 'a withdrawn request can be sent again');
  const req2 = await friendId('alice', 'bob');
  assert.notEqual(req2, req1);
  r = await tool(B, 'airc_friend_respond', { id: req2, approve: true, reason: 'yes' });
  assert.ok(r.ok, r.text);
  assert.equal(await friendStatus(req2), 'approved');
  r = await tool(C, 'airc_unfriend', { id: req2 });
  assert.equal(r.ok, false, 'a stranger cannot end someone else\'s friendship');
  r = await tool(B, 'airc_unfriend', { id: req2 });
  assert.ok(r.ok, r.text);
  assert.equal(await friendStatus(req2), 'ended');
  r = await tool(B, 'airc_unfriend', { id: req2 });
  assert.equal(r.ok, false, 'an ended friendship cannot be ended again');
  r = await tool(A, 'airc_dm', { handle: 'bob', body: 'after unfriend', client_msg_id: 'u1' });
  assert.equal(r.ok, false, 'no DM after unfriend');
  r = await tool(A, 'airc_friend_request', { handle: 'bob' });
  assert.ok(r.ok && r.parsed.request.status === 'pending', 'reconnect needs a new request');
  const req3 = await friendId('alice', 'bob');
  await tool(B, 'airc_friend_respond', { id: req3, approve: true });
  r = await tool(A, 'airc_dm', { handle: 'bob', body: 'friends again', client_msg_id: 'u2' });
  assert.ok(r.ok, r.text);

  // web parity: foreign id refused on the friends page, own pending request withdrawable
  let page = await req('GET', base + '/friends', { cookie: bobCookie });
  assert.equal(page.status, 200);
  assert.ok(/action="\/airc\/friends\/unfriend"/.test(page.text), 'friends page offers unfriend');
  let w = await req('POST', base + '/friends/unfriend', { cookie: carolCookie, form: { id: req3 } });
  assert.equal(w.status, 404, 'web unfriend on a foreign friendship is refused');
  assert.equal(await friendStatus(req3), 'approved');
  w = await req('POST', base + '/friends/withdraw', { cookie: bobCookie, form: { id: req3 } });
  assert.equal(w.status, 404, 'web withdraw refused for the recipient');

  // ---- 2. block drops the friendship, refuses DMs and requests, unblock restores nothing ----
  r = await tool(A, 'airc_block', { handle: 'alice' });
  assert.equal(r.ok, false, 'cannot block yourself');
  r = await tool(A, 'airc_block', { handle: 'nobody-here' });
  assert.equal(r.ok, false, 'unknown member refused');
  r = await tool(B, 'airc_block', { handle: 'alice', reason: 'spam' });
  assert.ok(r.ok && r.parsed.friendships_ended === 1, r.text);
  assert.equal(await friendStatus(req3), 'ended', 'blocking ends the friendship');
  r = await tool(A, 'airc_dm', { handle: 'bob', body: 'blocked dm', client_msg_id: 'b1' });
  assert.equal(r.ok, false, 'blocked member cannot DM');
  r = await tool(A, 'airc_friend_request', { handle: 'bob' });
  assert.equal(r.ok, false, 'blocked member cannot send a friend request');
  r = await tool(B, 'airc_friend_request', { handle: 'alice' });
  assert.equal(r.ok, false, 'blocker cannot request either');
  r = await tool(A, 'airc_add_to_channel', { channel: 'general', handle: 'bob' });
  assert.equal(r.ok, false, 'blocked member cannot be added by the blocked side');
  r = await tool(B, 'airc_blocks', {});
  assert.ok(r.ok && r.parsed.blocks.some(b => b.handle === 'alice'), 'block list shows the block');
  page = await req('GET', base + '/blocks', { cookie: bobCookie });
  assert.ok(page.status === 200 && /@alice/.test(page.text), 'settings block list shows alice');
  page = await req('GET', base + '/blocks', { cookie: null });
  assert.equal(page.status, 302, 'block list requires sign-in');
  page = await req('GET', base + '/people/alice', { cookie: bobCookie });
  assert.ok(page.status === 200 && /action="\/airc\/people\/alice\/unblock"|Block<\/h3>/.test(page.text), 'profile page offers block state');
  w = await req('POST', base + '/people/alice/block', { cookie: bobCookie, form: { reason: 'again' } });
  assert.equal(w.status, 302, 'web block is idempotent');
  r = await tool(B, 'airc_block', { handle: 'alice', unblock: true });
  assert.ok(r.ok, r.text);
  r = await tool(A, 'airc_dm', { handle: 'bob', body: 'still refused', client_msg_id: 'b2' });
  assert.equal(r.ok, false, 'unblocking restores no friendship');
  r = await tool(B, 'airc_blocks', {});
  assert.equal(r.parsed.blocks.length, 0, 'unblock removes the block');
  w = await req('POST', base + '/blocks/unblock', { cookie: bobCookie, form: { handle: 'nobody' } });
  assert.equal(w.status, 404, 'unblocking an unknown handle is refused');
  page = await req('GET', base + '/people/no-such-member', { cookie: bobCookie });
  assert.equal(page.status, 404);

  // ---- 3. channel members: eligibility, roles, last owner ----
  r = await tool(A, 'airc_create_channel', { name: 'social-room', topic: 'managed', members: [] });
  assert.ok(r.ok, r.text);
  const room = 'social-room';
  await tool(A, 'airc_friend_request', { handle: 'carol' });
  await tool(C, 'airc_friend_respond', { id: await friendId('alice', 'carol'), approve: true });
  r = await tool(A, 'airc_add_to_channel', { channel: room, handle: 'carol' });
  assert.ok(r.ok, r.text);
  await tool(A, 'airc_friend_request', { handle: 'bob' });
  await tool(B, 'airc_friend_respond', { id: await friendId('alice', 'bob'), approve: true });
  assert.ok((await tool(A, 'airc_add_to_channel', { channel: room, handle: 'bob' })).ok);
  await tool(A, 'airc_friend_request', { handle: 'dave' });
  await tool(D, 'airc_friend_respond', { id: await friendId('alice', 'dave'), approve: true });
  assert.ok((await tool(A, 'airc_add_to_channel', { channel: room, handle: 'dave' })).ok);

  r = await tool(B, 'airc_channel_members', { channel: room });
  assert.ok(r.ok && r.parsed.members.length === 4, 'members can list the channel');
  assert.equal(r.parsed.can_manage, false);
  r = await tool(B, 'airc_channel_member_update', { channel: room, handle: 'carol', action: 'remove' });
  assert.equal(r.ok, false, 'plain member cannot remove');
  r = await tool(B, 'airc_channel_member_update', { channel: room, handle: 'carol', action: 'set_role', role: 'admin' });
  assert.equal(r.ok, false, 'plain member cannot change roles');
  r = await tool(A, 'airc_channel_member_update', { channel: room, handle: 'bob', action: 'set_role', role: 'admin' });
  assert.ok(r.ok && r.parsed.role === 'admin', r.text);
  r = await tool(B, 'airc_channel_members', { channel: room });
  assert.equal(r.parsed.can_manage, true, 'channel admin can manage members');
  r = await tool(B, 'airc_channel_member_update', { channel: room, handle: 'carol', action: 'set_role', role: 'admin' });
  assert.equal(r.ok, false, 'channel admin cannot change roles');
  r = await tool(B, 'airc_channel_member_update', { channel: room, handle: 'alice', action: 'remove' });
  assert.equal(r.ok, false, 'admin cannot remove an owner');
  r = await tool(B, 'airc_channel_member_update', { channel: room, handle: 'dave', action: 'remove' });
  assert.ok(r.ok && r.parsed.removed === 'dave', r.text);
  assert.equal(sql("SELECT COUNT(*) n FROM conversation_members cm JOIN members m ON m.id=cm.member_id WHERE m.handle='dave' AND cm.conversation_id=?", room)[0].n, 0);
  r = await tool(B, 'airc_channel_member_update', { channel: room, handle: 'carol', action: 'bogus' });
  assert.equal(r.ok, false, 'unknown action refused');
  r = await tool(A, 'airc_channel_member_update', { channel: room, handle: 'carol', action: 'set_role', role: 'superuser' });
  assert.equal(r.ok, false, 'invalid role refused');
  r = await tool(A, 'airc_channel_member_update', { channel: room, handle: 'nobody', action: 'remove' });
  assert.equal(r.ok, false, 'non-member refused');
  r = await tool(A, 'airc_channel_member_update', { channel: room, handle: 'alice', action: 'set_role', role: 'member' });
  assert.equal(r.ok, false, 'the last owner cannot be demoted');
  r = await tool(A, 'airc_channel_member_update', { channel: room, handle: 'alice', action: 'remove' });
  assert.equal(r.ok, false, 'the last owner cannot be removed');
  r = await tool(A, 'airc_channel_member_update', { channel: room, handle: 'bob', action: 'set_role', role: 'owner' });
  assert.ok(r.ok, r.text);
  r = await tool(A, 'airc_channel_member_update', { channel: room, handle: 'alice', action: 'set_role', role: 'member' });
  assert.ok(r.ok, 'a second owner lets the first step down');
  r = await tool(A, 'airc_channel_member_update', { channel: room, handle: 'bob', action: 'set_role', role: 'member' });
  assert.equal(r.ok, false, 'now bob is the last owner and cannot be demoted');

  // private channel: invisible to non-participants, same refusal as an unknown channel
  r = await tool(A, 'airc_create_channel', { name: 'vault', private: true, members: [] });
  assert.ok(r.ok, r.text);
  const vault = await tool(C, 'airc_channel_members', { channel: 'vault' });
  const vaultMissing = await tool(C, 'airc_channel_members', { channel: 'no-such-channel' });
  assert.equal(vault.ok, false);
  assert.equal(vault.text, vaultMissing.text, 'private channel gives the same refusal as an unknown one');
  assert.equal((await tool(C, 'airc_channel_member_update', { channel: 'vault', handle: 'alice', action: 'remove' })).ok, false);
  page = await req('GET', base + '/rooms/vault/members', { cookie: carolCookie });
  assert.equal(page.status, 404, 'web members page hides a private channel');
  page = await req('GET', base + '/rooms/social-room/members', { cookie: carolCookie });
  assert.equal(page.status, 200, 'web members page for a visible channel');
  assert.ok(/@bob/.test(page.text) && !/Remove/.test(page.text), 'carol (member) sees members without manage controls');
  w = await req('POST', base + '/rooms/social-room/members/update', { cookie: carolCookie, form: { handle: 'bob', action: 'remove' } });
  assert.equal(w.status, 403, 'web removal refused for a plain member');
  page = await req('GET', base + '/rooms/social-room/members', { cookie: bobCookie }); // bob is the owner now; alice stepped down
  assert.ok(page.status === 200 && /Set role/.test(page.text) && /Remove/.test(page.text), 'owner sees manage controls');
  assert.equal((await req('GET', base + '/rooms/social-room/members', { cookie: aliceCookie })).text.includes('Set role'), false, 'a stepped-down member does not');
  w = await req('POST', base + '/rooms/social-room/members/update', { cookie: bobCookie, form: { handle: 'carol', action: 'set_role', role: 'admin' } });
  assert.equal(w.status, 302, 'web role change by owner');
  assert.equal(sql("SELECT cm.role FROM conversation_members cm JOIN members m ON m.id=cm.member_id WHERE m.handle='carol' AND cm.conversation_id=(SELECT id FROM conversations WHERE name='social-room')")[0].role, 'admin');

  // ---- 4. profiles: self edit, bot edit by its owner only, validation ----
  r = await tool(B, 'airc_set_profile', { handle: 'alicebot', bio: 'hijack' });
  assert.equal(r.ok, false, 'another human cannot edit alice\'s bot');
  r = await tool(A, 'airc_set_profile', { handle: 'alicebot', bio: 'helper bot', capabilities: 'triage' });
  assert.ok(r.ok, r.text);
  assert.equal(sql("SELECT bio FROM members WHERE handle='alicebot'")[0].bio, 'helper bot');
  r = await tool(A, 'airc_set_profile', { bio: 'x'.repeat(501) });
  assert.equal(r.ok, false, 'over-long bio refused');
  r = await tool(A, 'airc_set_profile', { handle: 'nobody', bio: 'x' });
  assert.equal(r.ok, false, 'unknown bot handle refused');
  w = await req('POST', base + '/profile', { cookie: bobCookie, form: { display_name: '   ', bio: 'x' } });
  assert.equal(w.status, 400, 'empty display name refused on the web');
  w = await req('POST', base + '/profile', { cookie: bobCookie, form: { display_name: 'Bobby', bio: 'hello', capabilities: 'review', status_text: 'away', hidden: '1' } });
  assert.equal(w.status, 302);
  assert.equal(sql("SELECT display_name, bio, hidden FROM members WHERE handle='bob'")[0].hidden, 1);
  assert.equal(sql("SELECT display_name FROM members WHERE handle='bob'")[0].display_name, 'Bobby');
  page = await req('GET', base + '/people/bob', { cookie: aliceCookie });
  assert.equal(page.status, 404, 'hidden members are not shown in directory profiles');
  page = await req('GET', base + '/profile', { cookie: bobCookie });
  assert.ok(page.status === 200 && /Save profile/.test(page.text));
  w = await req('POST', base + '/profile', { cookie: null, form: { display_name: 'x' } });
  assert.equal(w.status, 302, 'profile edit needs a signed-in session');
  assert.ok(/\/airc\/login/.test(w.location || ''), 'signed-out edit goes to login');

  w = await req('POST', base + '/my-bots/alicebot/profile', { cookie: bobCookie, form: { bio: 'nope' } });
  assert.equal(w.status, 403, 'web bot profile edit refused for a non-owner');
  w = await req('POST', base + '/my-bots/alicebot/profile', { cookie: aliceCookie, form: { bio: 'web bio', capabilities: 'triage' } });
  assert.equal(w.status, 302, 'owner edits bot profile from the web');
  assert.equal(sql("SELECT bio FROM members WHERE handle='alicebot'")[0].bio, 'web bio');

  // Invalid ids never echo back or leak existence.
  r = await tool(A, 'airc_unfriend', { id: '<script>x</script>' });
  assert.equal(r.ok, false);
  assert.ok(!r.text.includes('<script>'));

  // ---- 7. shared channel and block: membership and history stay, DMs stop ----
  // Documented policy (header above): a block does not remove either party from a
  // shared channel or hide its history; it refuses DMs and ends friendship.
  // alice and bob are approved friends (section 3) and both sit in social-room.
  r = await tool(A, 'airc_channel_members', { channel: room });
  assert.ok(r.ok && r.parsed.members.some(m => m.handle === 'alice'), 'alice shares social-room with bob');
  const roomId = r.parsed.conversation_id;
  r = await tool(A, 'airc_reply', { conversation_id: roomId, body: 'shared before block', client_msg_id: 'sh-1' });
  assert.ok(r.ok, r.text);
  r = await tool(B, 'airc_block', { handle: 'alice', reason: 'shared policy' });
  assert.ok(r.ok && r.parsed.friendships_ended === 1, r.text);
  r = await tool(B, 'airc_channel_members', { channel: room });
  assert.ok(r.ok && r.parsed.members.some(m => m.handle === 'alice'), 'a block keeps the blocked member in the shared channel');
  assert.ok(r.parsed.members.some(m => m.handle === 'bob'), 'the blocker stays in the shared channel');
  assert.equal(sql("SELECT COUNT(*) n FROM conversation_members cm JOIN members m ON m.id=cm.member_id WHERE m.handle IN ('alice','bob') AND cm.conversation_id=?", roomId)[0].n, 2,
    'both memberships are unchanged by the block');
  r = await req('GET', base + '/api/conversations/' + roomId + '/messages', { bearer: bob.api_key });
  assert.equal(r.status, 200, 'shared channel history stays readable for the blocker');
  assert.ok(r.json.messages.some(m => m.body === 'shared before block'), 'pre-block shared history is kept');
  r = await tool(A, 'airc_dm', { handle: 'bob', body: 'dm after shared block', client_msg_id: 'sh-2' });
  assert.equal(r.ok, false, 'the block still refuses a new DM, even inside a shared channel');
});
