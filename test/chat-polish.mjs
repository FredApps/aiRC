import { fixtureEnv } from './fixture-env.mjs';
// Chat message actions over HTTP and MCP: conversation-scoped search, own-message edit
// (window, ownership, refusals) and delete (tombstone, attachments revoked), reply
// validation, and the per-conversation attachment gallery (access, paging, limits).
// Runs against a real server with synthetic members; no browser.
import { closeFixture } from './close-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PASSWORD = 'chat-polish-password';
const PORT = 3431;

async function startServer(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-chatpolish-'));
  const base = `http://127.0.0.1:${PORT}/airc`;
  const srv = spawn('node', ['src/server.mjs'], { env: { ...fixtureEnv(), PORT, HOST: '127.0.0.1',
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
  const exec = (query, ...args) => {
    const db = new DatabaseSync(path.join(root, 'airc.sqlite'));
    try { return db.prepare(query).run(...args); } finally { db.close(); }
  };
  return { base, root, req, tool, login, sql, exec, out: () => out };
}

test('conversation search, own-message edit and delete, reply validation, and the attachment gallery', async t => {
  const S = await startServer(t);
  const { base, req, tool, login, sql, exec } = S;
  const adminCookie = await login('admin', 'test-admin-password');
  assert.ok(adminCookie, S.out());
  const mk = async handle => {
    const r = await req('POST', base + '/api/admin/members', { cookie: adminCookie,
      body: { handle, display_name: handle, type: 'human', password: PASSWORD, mint_key: true } });
    assert.equal(r.status, 201, r.text);
    return r.json;
  };
  const alice = await mk('alice'), bob = await mk('bob'), carol = await mk('carol');
  const cookie = { alice: await login('alice', PASSWORD), bob: await login('bob', PASSWORD), carol: await login('carol', PASSWORD) };
  const bearer = { alice: alice.api_key, bob: bob.api_key, carol: carol.api_key };
  assert.ok(cookie.alice && cookie.bob && cookie.carol, 'members sign in');

  // Two channels: lounge (alice and bob) and vault (alice only). Carol belongs to neither.
  let r = await req('POST', base + '/api/conversations', { cookie: cookie.alice, body: { kind: 'room', name: 'lounge' } });
  assert.equal(r.status, 201, r.text);
  const lounge = r.json.id;
  r = await req('POST', base + '/api/conversations', { cookie: cookie.alice, body: { kind: 'room', name: 'vault', visibility: 'private' } });
  assert.equal(r.status, 201, r.text);
  const vault = r.json.id;
  r = await req('POST', base + `/api/conversations/${lounge}/join`, { cookie: cookie.bob, body: {} });
  assert.ok(r.status < 300, 'bob joins lounge: ' + r.text);

  let seq = 0;
  const post = async (who, cid, body, extra = {}) => {
    const res = await req('POST', base + `/api/conversations/${cid}/messages`, { cookie: cookie[who],
      body: { body, client_msg_id: 'm' + (++seq), ...extra } });
    assert.equal(res.status, 201, res.text);
    return res.json.message;
  };
  const alpha = await post('alice', lounge, 'alpha needle in lounge');
  const beta = await post('bob', lounge, 'beta needle reply');
  const secret = await post('alice', vault, 'secret needle in vault');
  const files = await post('alice', lounge, 'see attached', { attachments: [{ filename: 'notes.txt', mime: 'text/plain', data_base64: Buffer.from('hello').toString('base64') }] });
  assert.equal(files.attachments.length, 1, 'attachment stored');
  const attachmentId = files.attachments[0].id;
  const attachmentUrl = files.attachments[0].url;

  // ---- search: conversation scope and access ----
  const search = async (who, q, scope) => req('GET', base + '/api/search?q=' + encodeURIComponent(q) + (scope ? '&conversation_id=' + scope : ''), { cookie: cookie[who] });
  let s = await search('bob', 'needle', lounge);
  assert.equal(s.status, 200, s.text);
  assert.deepEqual(s.json.results.map(m => m.id).sort(), [alpha.id, beta.id].sort(), 'scoped search returns only the lounge');
  assert.equal(s.json.scope, lounge);
  s = await search('bob', 'needle');
  assert.ok(!s.json.results.some(m => m.id === secret.id), 'unscoped search never returns a vault message to a non-member');
  s = await search('bob', 'needle', vault);
  assert.equal(s.status, 404, 'scope to an unreadable conversation is refused as not found');
  s = await search('carol', 'needle', lounge);
  assert.equal(s.status, 404, 'a non-member gets the same not-found answer as an unknown conversation');
  s = await search('carol', 'needle', 'room_does_not_exist');
  assert.equal(s.status, 404);
  s = await search('alice', 'needle', lounge);
  assert.ok(s.json.results.some(m => m.id === alpha.id), 'author searches their own conversation');

  // Search input limits and LIKE wildcards.
  assert.equal((await search('bob', '')).status, 400, 'empty query refused');
  assert.equal((await search('bob', 'x'.repeat(101))).status, 400, '101-character query refused');
  assert.equal((await search('bob', 'x'.repeat(100))).status, 200, '100-character query accepted');
  s = await search('bob', '%', lounge);
  assert.equal(s.status, 200, '% is a literal, not a wildcard');
  assert.deepEqual(s.json.results, []);

  // MCP parity: the same scope and refusal.
  let m = await tool(bearer.bob, 'airc_search', { query: 'needle', conversation_id: lounge });
  assert.ok(m.ok, m.text);
  assert.deepEqual(m.parsed.results.map(x => x.id).sort(), [alpha.id, beta.id].sort());
  m = await tool(bearer.carol, 'airc_search', { query: 'needle', conversation_id: lounge });
  assert.equal(m.ok, false, 'MCP scoped search refuses a non-member');

  // ---- reply quoting: same-conversation only ----
  let reply = await req('POST', base + `/api/conversations/${lounge}/messages`, { cookie: cookie.bob,
    body: { body: 'quoting alpha', client_msg_id: 'quote-ok', reply_to: alpha.id } });
  assert.equal(reply.status, 201, reply.text);
  assert.equal(reply.json.message.reply_to, alpha.id);
  reply = await req('POST', base + `/api/conversations/${lounge}/messages`, { cookie: cookie.bob,
    body: { body: 'quoting across rooms', client_msg_id: 'quote-cross', reply_to: secret.id } });
  assert.equal(reply.status, 400, 'a quote into another conversation is refused');
  reply = await req('POST', base + `/api/conversations/${lounge}/messages`, { cookie: cookie.bob,
    body: { body: 'bad pointer', client_msg_id: 'quote-bad', reply_to: 'abc' } });
  assert.equal(reply.status, 400, 'a non-numeric reply_to is refused');

  // ---- edit: author only, body only, window, refusals ----
  let e = await req('PATCH', base + `/api/conversations/${lounge}/messages/${alpha.id}`, { cookie: cookie.alice, body: { body: 'alpha needle edited' } });
  assert.equal(e.status, 200, e.text);
  assert.ok(e.json.edited_at, 'edit returns edited_at');
  const after = sql('SELECT body, edited_at FROM messages WHERE id=?', alpha.id)[0];
  assert.equal(after.body, 'alpha needle edited');
  assert.ok(after.edited_at > 0, 'edited_at is stored');
  let hist = await req('GET', base + `/api/conversations/${lounge}/messages?limit=100`, { cookie: cookie.bob });
  const shown = hist.json.messages.find(x => x.id === alpha.id);
  assert.equal(shown.body, 'alpha needle edited', 'other members see the edit on their next read');
  assert.ok(shown.edited_at, 'edited marker is visible to other members');
  assert.equal(hist.json.edit_window_ms, 15 * 60e3, 'the client is told the window');

  e = await req('PATCH', base + `/api/conversations/${lounge}/messages/${alpha.id}`, { cookie: cookie.bob, body: { body: 'hijack' } });
  assert.equal(e.status, 403, 'another member cannot edit the message');
  assert.equal(sql('SELECT body FROM messages WHERE id=?', alpha.id)[0].body, 'alpha needle edited');
  e = await req('PATCH', base + `/api/conversations/${vault}/messages/${alpha.id}`, { cookie: cookie.alice, body: { body: 'wrong room' } });
  assert.equal(e.status, 403, 'editing through another conversation path is refused');
  for (const bad of [{ body: '' }, { body: '   ' }, { body: 42 }, {}]) {
    e = await req('PATCH', base + `/api/conversations/${lounge}/messages/${beta.id}`, { cookie: cookie.bob, body: bad });
    assert.equal(e.status, 400, 'invalid edit body ' + JSON.stringify(bad));
  }
  e = await req('PATCH', base + `/api/conversations/${lounge}/messages/${beta.id}`, { cookie: cookie.bob, body: { body: 'x'.repeat(20001) } });
  assert.equal(e.status, 400, 'edit over 20000 characters refused');

  // The window: 16 minutes after posting, the edit is refused.
  const old = await post('alice', lounge, 'old message');
  exec('UPDATE messages SET created_at=? WHERE id=?', Date.now() - 16 * 60e3, old.id);
  e = await req('PATCH', base + `/api/conversations/${lounge}/messages/${old.id}`, { cookie: cookie.alice, body: { body: 'too late' } });
  assert.equal(e.status, 409, 'edit after the window is refused');
  assert.match(e.text, /window/);

  // Signed messages cannot be edited: a control-lane message, and a client-signed one.
  const control = await post('alice', lounge, 'decision recorded');
  exec("UPDATE messages SET control_lane='decision' WHERE id=?", control.id);
  e = await req('PATCH', base + `/api/conversations/${lounge}/messages/${control.id}`, { cookie: cookie.alice, body: { body: 'changed' } });
  assert.equal(e.status, 409, 'control-lane message cannot be edited');
  const signed = await post('alice', lounge, 'client signed text');
  exec("UPDATE messages SET client_signature='sig' WHERE id=?", signed.id);
  e = await req('PATCH', base + `/api/conversations/${lounge}/messages/${signed.id}`, { cookie: cookie.alice, body: { body: 'changed' } });
  assert.equal(e.status, 409, 'client-signed message cannot be edited');

  // MCP parity for edit.
  let mcp = await tool(bearer.alice, 'airc_edit_message', { message_id: alpha.id, body: 'alpha via mcp' });
  assert.ok(mcp.ok, mcp.text);
  assert.equal(sql('SELECT body FROM messages WHERE id=?', alpha.id)[0].body, 'alpha via mcp');
  mcp = await tool(bearer.bob, 'airc_edit_message', { message_id: alpha.id, body: 'bob via mcp' });
  assert.equal(mcp.ok, false, 'MCP edit refuses others\' messages');

  // ---- delete: tombstone, attachments revoked ----
  const media = async who => req('GET', attachmentUrl, { cookie: who ? cookie[who] : undefined });
  assert.equal((await media('bob')).status, 200, 'attachment readable before delete');
  let d = await req('DELETE', base + `/api/conversations/${lounge}/messages/${files.id}`, { cookie: cookie.bob });
  assert.equal(d.status, 403, 'another member cannot delete the message');
  d = await req('DELETE', base + `/api/conversations/${lounge}/messages/${files.id}`, { cookie: cookie.alice, body: undefined });
  assert.equal(d.status, 200, d.text);
  assert.equal(d.json.deleted, true);
  hist = await req('GET', base + `/api/conversations/${lounge}/messages?limit=100`, { cookie: cookie.bob });
  const tomb = hist.json.messages.find(x => x.id === files.id);
  assert.equal(tomb.deleted, true);
  assert.equal(tomb.body, '');
  assert.deepEqual(tomb.attachments, [], 'tombstone has no attachments');
  assert.equal(sql('SELECT COUNT(*) AS n FROM attachments WHERE id=?', attachmentId)[0].n, 0, 'attachment row removed');
  assert.equal((await media('bob')).status, 404, 'attachment is not readable after delete');
  assert.equal((await media('alice')).status, 404, 'author cannot read a deleted attachment either');
  assert.equal((await fetch(attachmentUrl, { redirect: 'manual' })).status, 404, 'a signed link stops working after delete');
  d = await req('DELETE', base + `/api/conversations/${lounge}/messages/${files.id}`, { cookie: cookie.alice });
  assert.equal(d.status, 200, 'deleting again is idempotent');
  e = await req('PATCH', base + `/api/conversations/${lounge}/messages/${files.id}`, { cookie: cookie.alice, body: { body: 'revive' } });
  assert.equal(e.status, 409, 'a deleted message cannot be edited');
  d = await req('DELETE', base + `/api/conversations/${lounge}/messages/${control.id}`, { cookie: cookie.alice });
  assert.equal(d.status, 409, 'control-lane message cannot be deleted');
  mcp = await tool(bearer.alice, 'airc_delete_message', { message_id: old.id });
  assert.ok(mcp.ok, mcp.text);
  assert.equal(sql('SELECT deleted FROM messages WHERE id=?', old.id)[0].deleted, 1, 'MCP delete tombstones the message');
  s = await search('bob', 'see attached', lounge);
  assert.deepEqual(s.json.results, [], 'deleted messages are not searchable');

  // ---- gallery: access, paging, limits, deleted excluded ----
  const gallery = async (who, cid, qs = '') => req('GET', base + `/api/conversations/${cid}/attachments${qs}`, { cookie: cookie[who] });
  const items = [];
  for (let i = 0; i < 5; i++) {
    const msg = await post(i % 2 ? 'bob' : 'alice', lounge, 'shared file ' + i, { attachments: [{ filename: 'f' + i + '.txt', mime: 'text/plain', data_base64: Buffer.from('x' + i).toString('base64') }] });
    items.push(msg.attachments[0].id);
  }
  const extra = await post('alice', lounge, 'two at once', { attachments: [
    { filename: 'a.txt', mime: 'text/plain', data_base64: Buffer.from('a').toString('base64') },
    { filename: 'b.txt', mime: 'text/plain', data_base64: Buffer.from('b').toString('base64') }] });
  assert.equal(extra.attachments.length, 2);
  const everything = (await gallery('bob', lounge, '?limit=100')).json.attachments;
  assert.equal(everything.length, 7, 'every live attachment in the lounge (5 + 2)');
  assert.ok(!everything.some(a => a.id === attachmentId), 'deleted-message attachment is excluded');
  assert.equal(everything[0].id, extra.attachments[1].id, 'newest first');
  assert.ok(everything.every(a => a.message_id && a.sender && a.created_at), 'each item names its message and sender');

  // Pages of 3 walk the whole list once: no gaps, no repeats.
  const seen = [];
  let before = null, pages = 0;
  do {
    const page = (await gallery('bob', lounge, '?limit=3' + (before ? '&before_id=' + before : ''))).json;
    assert.ok(page.attachments.length <= 3);
    seen.push(...page.attachments.map(a => a.id));
    before = page.next_before_id;
    pages++;
  } while (before && pages < 10);
  assert.equal(pages, 3, 'seven items in pages of three is three pages');
  assert.deepEqual(seen, everything.map(a => a.id), 'paging returns the same list in the same order');
  assert.equal(new Set(seen).size, seen.length, 'no repeats across pages');

  // Kind filter.
  assert.equal((await gallery('bob', lounge, '?kind=image')).json.attachments.length, 0, 'no images in the lounge');
  assert.equal((await gallery('bob', lounge, '?kind=file')).json.attachments.length, 7);
  assert.equal((await gallery('bob', lounge, '?kind=bogus')).status, 400);

  // Access: a non-member and a member of another room get no files.
  assert.equal((await gallery('carol', lounge)).status, 403, 'non-member cannot list lounge files');
  assert.equal((await gallery('bob', vault)).status, 403, 'bob cannot list vault files');
  assert.equal((await gallery('alice', vault)).status, 200, 'vault owner can list vault files');
  assert.equal((await gallery('alice', vault)).json.attachments.length, 0);

  // Invalid inputs.
  for (const qs of ['?limit=0', '?limit=101', '?limit=abc', '?limit=1.5', '?before_id=-1', '?before_id=abc']) {
    assert.equal((await gallery('bob', lounge, qs)).status, 400, 'refused: ' + qs);
  }

  // MCP parity for the gallery.
  mcp = await tool(bearer.bob, 'airc_list_attachments', { conversation_id: lounge, limit: 100 });
  assert.ok(mcp.ok, mcp.text);
  assert.equal(mcp.parsed.attachments.length, 7);
  mcp = await tool(bearer.carol, 'airc_list_attachments', { conversation_id: lounge });
  assert.equal(mcp.ok, false, 'MCP gallery refuses a non-member');
  mcp = await tool(bearer.bob, 'airc_list_attachments', { conversation_id: lounge, kind: 'nope' });
  assert.equal(mcp.ok, false, 'MCP gallery refuses an unknown kind');

  // Empty states: a member with no channels, DMs or friends is told what to do next.
  r = await req('GET', base + '/overview', { cookie: cookie.carol });
  assert.equal(r.status, 200, r.text);
  assert.match(r.text, /No channels of your own yet/, 'Home explains how to start a channel');
  assert.match(r.text, /No direct messages yet/, 'Home explains direct messages');
  r = await req('GET', base + '/friends', { cookie: cookie.carol });
  assert.equal(r.status, 200, r.text);
  assert.match(r.text, /No friends yet/, 'Friends explains how to add a friend');
});
