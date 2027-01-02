import { fixtureEnv } from './fixture-env.mjs';
// Per-member conversation state: close/reopen, archive/unarchive, mute/snooze,
// pin order, unread counts and mark read. HTTP-level against a real server with
// synthetic members; the web pages and MCP tools share one core.
import { closeFixture } from './close-fixture.mjs';
import { mayWake, MUTE_FOREVER } from '../src/wake-state.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PASSWORD = 'conversation-state-password';

async function startServer(t, port) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-convstate-'));
  const base = `http://127.0.0.1:${port}/airc`;
  const srv = spawn('node', ['src/server.mjs'], { env: { ...fixtureEnv(), PORT: port, HOST: '127.0.0.1',
    BASE_URL: base, DATA_DIR: root, MEDIA_DIR: path.join(root, 'media'), PEPPER: 'test-pepper',
    SESSION_SECRET: 'test-session', ADMIN_HANDLE: 'admin', ADMIN_NAME: 'Admin',
    ADMIN_PASSWORD: 'test-admin-password' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  srv.stdout.on('data', d => { out += d; }); srv.stderr.on('data', d => { out += d; });
  t.after(() => closeFixture(srv, root));
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/health')).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  const req = async (method, url, { body, cookie, bearer } = {}) => {
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (cookie) headers.cookie = cookie;
    if (bearer) headers.authorization = 'Bearer ' + bearer;
    const r = await fetch(url, { method, redirect: 'manual', headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json };
  };
  // MCP tool call: ok = transport accepted it and the tool did not report an error.
  const tool = async (bearer, name, args = {}) => {
    const r = await req('POST', base + '/mcp', { bearer,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
    const raw = r.json?.result?.content?.[0]?.text ?? '';
    let parsed = null; try { parsed = JSON.parse(raw); } catch {}
    return { status: r.status, ok: r.status === 200 && !r.json?.result?.isError, text: raw, parsed };
  };
  const login = async (handle, password) => {
    const r = await fetch(base + '/login', { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ handle, password }).toString() });
    return r.headers.get('set-cookie')?.split(';')[0];
  };
  const sql = (query, ...args) => {
    const db = new DatabaseSync(path.join(root, 'airc.sqlite'), { readOnly: true });
    try { return db.prepare(query).all(...args); } finally { db.close(); }
  };
  // Writable access for fixtures only (friendships, clock-dependent rows).
  const exec = (query, ...args) => {
    const db = new DatabaseSync(path.join(root, 'airc.sqlite'));
    try { return db.prepare(query).run(...args); } finally { db.close(); }
  };
  return { base, root, req, tool, login, sql, exec, out: () => out };
}

test('conversation state: per-member close, archive, mute, pin, unread', async t => {
  const S = await startServer(t, 3293);
  const { base, req, tool, login, sql, exec } = S;
  const adminCookie = await login('admin', 'test-admin-password');
  assert.ok(adminCookie, S.out());
  const mk = async handle => {
    const r = await req('POST', base + '/api/admin/members', { cookie: adminCookie,
      body: { handle, display_name: handle, type: 'human', password: PASSWORD, mint_key: true } });
    assert.equal(r.status, 201, r.text);
    return r.json;
  };
  const alice = await mk('alice'), bob = await mk('bob'), carol = await mk('carol'), dave = await mk('dave');
  const cookies = {
    alice: await login('alice', PASSWORD), bob: await login('bob', PASSWORD), carol: await login('carol', PASSWORD),
    dave: await login('dave', PASSWORD),
  };
  assert.ok(cookies.alice && cookies.bob && cookies.carol && cookies.dave, 'members sign in');
  const idOf = handle => sql('SELECT id FROM members WHERE handle=?', handle)[0].id;
  // Humans in different owner circles hear each other only through an approved friendship
  // (inbox and unread counts share that rule), so seed one for each pair.
  for (const [a, b] of [['alice', 'bob'], ['alice', 'carol'], ['bob', 'carol']]) {
    exec("INSERT INTO friendships(id,from_owner,to_owner,status,created_at) VALUES(?,?,?,'approved',?)",
      'f_' + a + b, idOf(a), idOf(b), Date.now());
  }
  const bearer = { alice: alice.api_key, bob: bob.api_key, carol: carol.api_key, dave: dave.api_key };
  const cookieOf = who => cookies[who];

  let r = await tool(bearer.alice, 'airc_create_channel', { name: 'lounge' });
  assert.ok(r.ok, r.text);
  r = await tool(bearer.alice, 'airc_create_channel', { name: 'garden' });
  assert.ok(r.ok, r.text);
  r = await tool(bearer.alice, 'airc_create_channel', { name: 'vault', private: true });
  assert.ok(r.ok, r.text);
  const lounge = sql("SELECT id FROM conversations WHERE name='lounge'")[0].id;
  const garden = sql("SELECT id FROM conversations WHERE name='garden'")[0].id;
  const vault = sql("SELECT id FROM conversations WHERE name='vault'")[0].id;
  for (const c of ['lounge', 'garden']) {
    r = await tool(bearer.bob, 'airc_join_channel', { channel: c });
    assert.ok(r.ok, r.text);
  }
  let client = 0;
  const say = async (who, cid, body) => {
    const res = await tool(bearer[who], 'airc_reply', { conversation_id: cid, body, client_msg_id: 'c' + (++client) });
    assert.ok(res.ok, res.text);
  };

  // helpers over the web list (the same core the MCP tools use)
  const list = async (who, view = 'all') => {
    const res = await req('GET', base + '/api/conversations?view=' + view, { cookie: cookieOf(who) });
    assert.equal(res.status, 200, res.text);
    return res.json;
  };
  const ids = async (who, view) => (await list(who, view)).conversations.map(c => c.id);
  const stateOf = async (who, cid) => (await list(who)).conversations.find(c => c.id === cid)?.state;
  const act = (who, cid, action, extra = {}) => req('POST', base + `/api/conversations/${encodeURIComponent(cid)}/state`,
    { cookie: cookieOf(who), body: { action, ...extra } });
  const markAll = who => req('POST', base + '/api/conversations/read-all', { cookie: cookieOf(who), body: {} });
  const watcherPending = (who, sinceId) => req('GET', base + '/api/watcher/pending?since_id=' + sinceId, { bearer: bearer[who] });
  const maxId = () => sql('SELECT COALESCE(MAX(id),0) id FROM messages')[0].id;

  // Empty state: a member with nothing closed, archived or muted.
  assert.deepEqual(await ids('dave', 'closed'), [], 'empty closed view');
  assert.deepEqual(await ids('dave', 'archived'), [], 'empty archived view');
  assert.equal((await list('dave')).unread_total, 0, 'empty unread total');

  // ---- 1. state isolation: one member's close never changes another member's view ----
  await say('alice', lounge, 'hello lounge');
  await say('alice', garden, 'hello garden');
  await markAll('bob');
  r = await act('bob', lounge, 'close');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state.closed, true);
  assert.ok(!(await ids('bob', 'open')).includes(lounge), 'closed leaves bob open list');
  assert.ok((await ids('bob', 'closed')).includes(lounge), 'closed shows in bob closed list');
  assert.ok((await ids('bob', 'all')).includes(lounge), 'history kept: still listed in all');
  assert.ok((await ids('alice', 'open')).includes(lounge), 'alice still has lounge open');
  assert.ok(!(await ids('alice', 'closed')).includes(lounge), 'alice not closed by bob');
  assert.equal((await stateOf('alice', lounge)).closed, false);

  // ---- 2. a new message reopens a closed conversation; search still finds closed history ----
  await say('alice', lounge, 'zebra-close-probe');
  assert.ok((await ids('bob', 'open')).includes(lounge), 'new message reopens for bob');
  assert.equal((await stateOf('bob', lounge)).closed, false);
  r = await act('bob', lounge, 'close');
  assert.equal(r.status, 200);
  await say('alice', lounge, 'second message after close');
  assert.ok((await ids('bob', 'open')).includes(lounge), 'reopened again by second message');
  r = await req('GET', base + '/api/search?q=zebra-close-probe', { cookie: cookieOf('bob') });
  assert.ok(r.json.results.some(m => m.body.includes('zebra-close-probe')), 'search finds closed history');

  // ---- 3. archive: leaves open list, stays searchable, new message does not unarchive ----
  await say('alice', lounge, 'zebra-archive-probe');
  r = await act('bob', lounge, 'archive');
  assert.equal(r.status, 200, r.text);
  assert.ok(!(await ids('bob', 'open')).includes(lounge), 'archived leaves open list');
  assert.ok(!(await ids('bob', 'closed')).includes(lounge), 'archived is not in closed list');
  assert.ok((await ids('bob', 'archived')).includes(lounge), 'archived list has it');
  r = await req('GET', base + '/api/search?q=zebra-archive-probe', { cookie: cookieOf('bob') });
  assert.ok(r.json.results.some(m => m.body.includes('zebra-archive-probe')), 'archived stays searchable');
  await say('alice', lounge, 'after archive message');
  const archivedState = await stateOf('bob', lounge);
  assert.equal(archivedState.archived, true, 'new message does not unarchive');
  assert.ok(archivedState.unread >= 1, 'archived conversation keeps counting unread');
  assert.ok((await ids('bob', 'archived')).includes(lounge));
  r = await act('bob', lounge, 'unarchive');
  assert.equal(r.status, 200);
  assert.ok((await ids('bob', 'open')).includes(lounge), 'unarchive restores to open list');
  assert.ok((await stateOf('bob', lounge)).unread >= 1, 'unread preserved through archive');

  // ---- 4. pin order: pinned first by pin time, stable when messages arrive ----
  r = await act('bob', garden, 'pin');
  assert.equal(r.status, 200);
  await act('bob', lounge, 'pin');
  let order = (await list('bob', 'open')).conversations.map(c => c.id);
  assert.ok(order.indexOf(garden) < order.indexOf(lounge), 'first pinned comes first');
  assert.deepEqual(order.slice(0, 2), [garden, lounge], 'pinned conversations lead, in pin order');
  await act('bob', lounge, 'pin'); // pinning again keeps its place
  await say('alice', lounge, 'bumps lounge activity');
  order = (await list('bob', 'open')).conversations.map(c => c.id);
  assert.ok(order.indexOf(garden) < order.indexOf(lounge), 'order stable after new messages');
  await act('bob', garden, 'unpin');
  assert.equal((await stateOf('bob', garden)).pinned, false);
  await act('bob', lounge, 'unpin');

  // ---- 5. mute: does not wake the member; inbox and conversation still show it ----
  const cursorBefore = maxId();
  r = await act('bob', lounge, 'mute');
  assert.equal(r.json.state.muted, true);
  assert.equal(r.json.state.muted_indefinitely, true);
  await say('alice', lounge, 'muted lounge message');
  let pending = await watcherPending('bob', cursorBefore);
  assert.equal(pending.json.pending, false, 'muted conversation does not wake the watcher');
  await say('alice', garden, 'garden wakes bob');
  pending = await watcherPending('bob', cursorBefore);
  assert.equal(pending.json.pending, true, 'unmuted conversation still wakes the watcher');
  await act('bob', lounge, 'unmute');
  const unmutedFrom = maxId();
  await say('alice', lounge, 'lounge audible again');
  pending = await watcherPending('bob', unmutedFrom);
  assert.equal(pending.json.pending, true, 'unmute restores wake');
  // the inbox is a pull path: muted messages are still delivered there
  r = await act('bob', lounge, 'mute');
  const inbox = await tool(bearer.bob, 'airc_inbox', { since_id: cursorBefore });
  assert.ok(inbox.ok, inbox.text);
  assert.ok(inbox.parsed.messages.some(m => m.body === 'muted lounge message'), 'muted message still in the inbox (pull path)');
  await act('bob', lounge, 'unmute');

  // ---- 6. snooze: duration then automatic unmute ----
  r = await act('bob', lounge, 'snooze', { minutes: 30 });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state.muted, true);
  assert.ok(r.json.state.muted_until, 'snooze reports its end');
  for (const bad of [0, 10081, 1.5, 'soon']) {
    const res = await act('bob', lounge, 'snooze', { minutes: bad });
    assert.equal(res.status, 400, 'snooze minutes ' + bad + ' refused');
  }
  exec('UPDATE member_conversation_state SET mute_until=? WHERE member_id=? AND conversation_id=?',
    Date.now() - 1000, idOf('bob'), lounge);
  assert.equal((await stateOf('bob', lounge)).muted, false, 'expired snooze is unmuted');
  assert.equal(sql('SELECT mute_until m FROM member_conversation_state WHERE member_id=? AND conversation_id=?', idOf('bob'), lounge)[0].m, 0,
    'expired snooze row cleared on read');

  // ---- 7. unread counts, mark read, archive/mute combinations ----
  await markAll('bob');
  assert.equal((await list('bob')).unread_total, 0, 'mark all read zeroes the total');
  await say('alice', lounge, 'u1');
  await say('alice', lounge, 'u2');
  let bobList = await list('bob');
  assert.equal(bobList.conversations.find(c => c.id === lounge).state.unread, 2, 'two unread in lounge');
  assert.ok(bobList.unread_total >= 2, 'total counts unread');
  r = await act('bob', lounge, 'mark_read');
  assert.equal(r.json.state.unread, 0, 'mark single read');
  // the inbox agrees with the read point: messages at or before it are not returned again
  const afterRead = await tool(bearer.bob, 'airc_inbox', { since_id: 0 });
  assert.ok(afterRead.ok, afterRead.text);
  assert.ok(!afterRead.parsed.messages.some(m => m.conversation === lounge), 'marked-read lounge messages are not in the inbox');
  // airc_inbox itself advances the global read cursor, so check counts before any inbox call
  await say('alice', lounge, 'u3');
  assert.equal((await stateOf('bob', lounge)).unread, 1, 'transition after mark read');
  // archived and muted conversations keep their own count but leave the total
  await act('bob', lounge, 'archive');
  assert.equal((await stateOf('bob', lounge)).unread, 1, 'archived lounge still counts itself');
  await act('bob', lounge, 'unarchive');
  await act('bob', garden, 'mute');
  await say('alice', garden, 'muted garden');
  const gardenState = await stateOf('bob', garden);
  assert.equal(gardenState.muted, true);
  assert.ok(gardenState.unread >= 1, 'muted garden keeps its own count');
  const snapshot = (await list('bob')).conversations;
  const expectedTotal = snapshot.reduce((n, c) => n + (c.state.archived || c.state.muted ? 0 : c.state.unread), 0);
  assert.equal((await list('bob')).unread_total, expectedTotal, 'total = unread outside archived and muted');
  assert.ok(expectedTotal < snapshot.reduce((n, c) => n + c.state.unread, 0), 'muted garden is left out of the total');
  await act('bob', garden, 'unmute');
  r = await markAll('bob');
  assert.equal(r.status, 200);
  assert.equal(r.json.unread_total, 0, 'mark all read returns the new total');
  assert.equal((await list('bob')).unread_total, 0);

  // ---- 8. foreign and invalid conversation ids refused without leaking ----
  const foreign = await act('carol', vault, 'close');
  const missing = await act('carol', 'room_does_not_exist', 'close');
  assert.equal(foreign.status, 404, 'private conversation refused for outsider');
  assert.equal(missing.status, 404);
  assert.equal(foreign.json.error, missing.json.error, 'same refusal for foreign and missing ids');
  assert.ok(!(await ids('carol', 'all')).includes(vault), 'private conversation not listed to outsider');
  const badEncoding = await req('POST', base + '/api/conversations/%E0%A4%A/state', { cookie: cookieOf('bob'), body: { action: 'close' } });
  assert.equal(badEncoding.status, 404, 'malformed id refused');
  const badAction = await act('bob', lounge, 'explode');
  assert.equal(badAction.status, 400, 'unknown action refused');
  const badView = await req('GET', base + '/api/conversations?view=secret', { cookie: cookieOf('bob') });
  assert.equal(badView.status, 400, 'unknown view refused');
  const noId = await req('POST', base + '/api/conversations/read-all/state', { cookie: cookieOf('bob'), body: { action: 'close' } });
  assert.equal(noId.status, 404, 'state path without a real conversation refused');
  const mcpForeign = await tool(bearer.carol, 'airc_conversation_state', { conversation_id: vault, action: 'pin' });
  assert.equal(mcpForeign.ok, false, 'MCP refuses a foreign conversation');
  assert.ok(!mcpForeign.text.includes('vault'), 'refusal does not name the conversation');
  const mcpBad = await tool(bearer.bob, 'airc_conversation_state', { conversation_id: lounge, action: 'snooze', minutes: 0 });
  assert.equal(mcpBad.ok, false, 'MCP refuses bad snooze');

  // ---- 9. MCP shares the same core ----
  const mcpList = await tool(bearer.bob, 'airc_conversations', { view: 'open' });
  assert.ok(mcpList.ok, mcpList.text);
  assert.ok(mcpList.parsed.some(c => c.id === lounge && c.state && c.state.archived === false), 'MCP list carries state');
  const mcpPin = await tool(bearer.bob, 'airc_conversation_state', { conversation_id: garden, action: 'pin' });
  assert.ok(mcpPin.ok, mcpPin.text);
  assert.equal(mcpPin.parsed.state.pinned, true, 'MCP pin visible to web list');
  assert.equal((await stateOf('bob', garden)).pinned, true);
  await tool(bearer.bob, 'airc_conversation_state', { conversation_id: garden, action: 'unpin' });
  const mcpAll = await tool(bearer.bob, 'airc_conversation_state', { action: 'mark_all_read' });
  assert.ok(mcpAll.ok, mcpAll.text);
  assert.equal(mcpAll.parsed.unread_total, 0);
  const mcpBadView = await tool(bearer.bob, 'airc_conversations', { view: 'nope' });
  assert.equal(mcpBadView.ok, false, 'MCP refuses unknown view');

  // ---- 10. the new core and the wake decision agree ----
  assert.equal(mayWake({ mute_until: MUTE_FOREVER }, Date.now()), false);
  assert.equal(mayWake({ mute_until: 0 }, Date.now()), true);
});
