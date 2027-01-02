import { fixtureEnv } from './fixture-env.mjs';
// Account control: owner bot deletion and key rotation, admin member actions
// (disable/enable, force sign-out, reset link, driven-by, type, removal) and
// browser session list/revocation. HTTP-level against a real server with
// synthetic members; the web pages and MCP tools share one core.
import { closeFixture } from './close-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PASSWORD = 'account-control-password';

async function startServer(t, port) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-account-'));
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
    return { status: r.status, ok: r.status === 200 && !r.json?.result?.isError, text: raw, parsed, cacheControl: r.cacheControl };
  };
  const login = async (handle, password, extra = {}) => (await req('POST', base + '/login', { form: { handle, password }, ...extra })).cookie;
  const sql = (query, ...args) => {
    const db = new DatabaseSync(path.join(root, 'airc.sqlite'), { readOnly: true });
    try { return db.prepare(query).all(...args); } finally { db.close(); }
  };
  return { base, root, req, tool, login, sql, out: () => out };
}

test('account control: bots, admin member actions, sessions', async t => {
  const S = await startServer(t, 3271);
  const { base, req, tool, login, sql } = S;
  const fredCookie = await login('fred', 'test-admin-password');
  assert.ok(fredCookie, S.out());
  const mkMember = async (handle, type, extra = {}) => {
    const r = await req('POST', base + '/api/admin/members', { cookie: fredCookie, body: { handle, display_name: handle, type, ...extra } });
    assert.equal(r.status, 201, r.text);
    return r.json;
  };
  const alice = await mkMember('alice', 'human', { password: PASSWORD, mint_key: true });
  const bob = await mkMember('bob', 'human', { password: PASSWORD, mint_key: true });
  const carol = await mkMember('carol', 'human', { password: PASSWORD, mint_key: true });
  const dave = await mkMember('dave', 'human', { password: PASSWORD });
  const aliceBot = await mkMember('alicebot', 'muse', { owner_handle: 'alice', mint_key: true });
  const bobBot = await mkMember('bobbot', 'muse', { owner_handle: 'bob', mint_key: true });
  await mkMember('carolbot', 'muse', { owner_handle: 'carol', mint_key: true });
  const opBot = await mkMember('opbot', 'muse', { owner_handle: 'fred', role: 'operator', mint_key: true });
  const aliceCookie = await login('alice', PASSWORD);
  const bobCookie = await login('bob', PASSWORD);
  const carolCookie = await login('carol', PASSWORD);
  assert.ok(aliceCookie && bobCookie && carolCookie, 'members sign in');

  // Something for the soon-deleted bot to have said, so kept history can be checked.
  let r = await tool({ bearer: aliceBot.api_key }, 'airc_reply', { conversation_id: 'board', body: 'hello from alicebot', client_msg_id: 'ab1' });
  assert.ok(r.ok, r.text);
  const botMessages = () => sql("SELECT COUNT(*) n FROM messages WHERE sender_id=(SELECT id FROM members WHERE handle='alicebot')")[0].n;
  const before = botMessages();
  assert.ok(before >= 1);

  // ---- 1. bot deletion: owner only, refusals, revocation, history kept ----
  let page = await req('GET', base + '/my-bots/alicebot/delete', { cookie: bobCookie });
  assert.equal(page.status, 403, 'non-owner gets the same refusal as an unknown bot');
  assert.ok(!page.text.includes('alicebot'), 'no bot detail for a non-owner');
  let del = await req('POST', base + '/my-bots/alicebot/delete', { cookie: bobCookie, form: { confirm: 'alicebot' } });
  assert.equal(del.status, 403, 'non-owner cannot delete');
  assert.equal(sql("SELECT status FROM members WHERE handle='alicebot'")[0].status, 'active');
  r = await tool({ bearer: bob.api_key }, 'airc_delete_bot', { handle: 'alicebot' });
  assert.equal(r.ok, false, 'non-owner MCP delete refused');
  r = await tool({ bearer: alice.api_key }, 'airc_delete_bot', { handle: 'alice' });
  assert.equal(r.ok, false, 'a human is never deleted as a bot');
  del = await req('POST', base + '/my-bots/alicebot/delete', { cookie: aliceCookie, form: { confirm: 'alice' } });
  assert.equal(del.status, 400, 'mismatched confirmation refused');
  assert.equal(sql("SELECT status FROM members WHERE handle='alicebot'")[0].status, 'active', 'nothing deleted on mismatch');
  page = await req('GET', base + '/my-bots/alicebot/delete', { cookie: aliceCookie });
  assert.equal(page.status, 200);
  assert.ok(/conversation history is kept/.test(page.text), 'confirmation says what is kept');
  del = await req('POST', base + '/my-bots/alicebot/delete', { cookie: aliceCookie, form: { confirm: 'alicebot' } });
  assert.equal(del.status, 302, 'owner deletes the bot');
  assert.equal(sql("SELECT status FROM members WHERE handle='alicebot'")[0].status, 'deleted');
  assert.equal((await tool({ bearer: aliceBot.api_key }, 'airc_whoami')).ok, false, 'deleted bot key refused immediately');
  assert.equal(sql("SELECT COUNT(*) n FROM api_keys WHERE member_id=(SELECT id FROM members WHERE handle='alicebot') AND revoked=0")[0].n, 0);
  assert.equal(botMessages(), before, 'conversation history kept');
  del = await req('POST', base + '/my-bots/alicebot/delete', { cookie: aliceCookie, form: { confirm: 'alicebot' } });
  assert.equal(del.status, 404, 'double delete refused');
  r = await tool({ bearer: alice.api_key }, 'airc_delete_bot', { handle: 'alicebot' });
  assert.equal(r.ok, false, 'double delete via MCP refused');
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE action='bot.delete' AND target='alicebot'")[0].n, 1, 'one audit row for the delete');

  // ---- 2. key rotation: owner only; old key dies now; new key shown once ----
  r = await tool({ bearer: carol.api_key }, 'airc_rotate_bot_key', { handle: 'bobbot' });
  assert.equal(r.ok, false, 'non-owner MCP rotation refused');
  const refused = await req('POST', base + '/my-bots/bobbot/rotate-key', { cookie: carolCookie });
  assert.equal(refused.status, 403, 'non-owner web rotation refused');
  const rot = await req('POST', base + '/my-bots/bobbot/rotate-key', { cookie: bobCookie });
  assert.equal(rot.status, 200, 'owner rotates via web');
  assert.equal(rot.cacheControl, 'no-store', 'the page with the new key is never cached');
  const newKey = (rot.text.match(/airc_live_[A-Za-z0-9_-]+/) || [])[0];
  assert.ok(newKey, 'new key shown on the page');
  assert.equal((await tool({ bearer: bobBot.api_key }, 'airc_whoami')).ok, false, 'old key refused immediately');
  assert.equal((await tool({ bearer: newKey }, 'airc_whoami')).ok, true, 'new key works');
  r = await tool({ bearer: bob.api_key }, 'airc_rotate_bot_key', { handle: 'bobbot' });
  assert.equal(r.ok, true, 'owner rotates via MCP');
  assert.equal((await tool({ bearer: newKey }, 'airc_whoami')).ok, false, 'MCP rotation retires the web key too');
  r = await tool({ bearer: bob.api_key }, 'airc_rotate_bot_key', { handle: 'nobody-here' });
  assert.equal(r.ok, false, 'unknown bot rotation refused');
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE action='api_key.rotate'")[0].n, 2, 'each rotation audited once');
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE detail LIKE '%airc_live_%' OR metadata LIKE '%airc_live_%'")[0].n, 0, 'no key value in audit');

  // ---- 3. admin actions: non-admins refused everywhere ----
  let s = await req('POST', base + '/admin/members/bobbot/suspend', { cookie: aliceCookie, form: {} });
  assert.equal(s.status, 403, 'non-admin web admin action refused');
  s = await req('GET', base + '/admin/members/bob/remove', { cookie: carolCookie });
  assert.equal(s.status, 403, 'non-admin gets no remove confirmation');
  assert.equal((await tool({ bearer: carol.api_key }, 'airc_admin_member', { action: 'disable', handle: 'bob' })).ok, false, 'non-admin MCP refused');
  assert.equal((await tool({ bearer: opBot.api_key }, 'airc_admin_member', { action: 'remove', handle: 'dave' })).ok, false, 'operator cannot remove');
  assert.equal(sql("SELECT status FROM members WHERE handle='bob'")[0].status, 'active', 'refused calls change nothing');
  assert.equal(sql("SELECT status FROM members WHERE handle='dave'")[0].status, 'active');

  // ---- 4. disable / enable: login, API and sessions stop at once ----
  const bobSession = await login('bob', PASSWORD);
  s = await req('POST', base + '/admin/members/bob/suspend', { cookie: fredCookie, form: {} });
  assert.equal(s.status, 302, 'admin disables a human');
  assert.equal(sql("SELECT status FROM members WHERE handle='bob'")[0].status, 'suspended');
  assert.equal((await req('GET', base + '/settings', { cookie: bobSession })).status, 302, 'disabled: existing session refused');
  assert.equal((await tool({ bearer: bob.api_key }, 'airc_whoami')).ok, false, 'disabled: API key refused');
  assert.equal(await login('bob', PASSWORD), undefined, 'disabled: login refused');
  assert.equal(sql("SELECT COUNT(*) n FROM web_sessions WHERE member_id=(SELECT id FROM members WHERE handle='bob')")[0].n, 0);
  s = await req('POST', base + '/admin/members/fred/suspend', { cookie: fredCookie, form: {} });
  assert.equal(s.status, 403, 'cannot disable yourself');
  s = await req('POST', base + '/admin/members/bob/unsuspend', { cookie: fredCookie, form: {} });
  assert.equal(s.status, 302, 'admin re-enables');
  assert.ok(await login('bob', PASSWORD), 're-enabled member signs in');
  assert.equal((await tool({ bearer: bob.api_key }, 'airc_whoami')).ok, true, 'API key works again after enable');
  // The same action works on a bot through MCP with an admin's session cookie.
  r = await tool({ cookie: fredCookie }, 'airc_admin_member', { action: 'disable', handle: 'bobbot' });
  assert.equal(r.ok, true, 'admin disables a bot over MCP');
  assert.equal((await tool({ bearer: newKey }, 'airc_whoami')).ok, false, 'disabled bot key refused');
  r = await tool({ cookie: fredCookie }, 'airc_admin_member', { action: 'enable', handle: 'bobbot' });
  assert.equal(r.ok, true, 'admin enables the bot again');

  // ---- 5. force sign-out: every browser session ends, API keys untouched ----
  const sessA = await login('bob', PASSWORD, { userAgent: 'Agent-A' });
  const sessB = await login('bob', PASSWORD, { userAgent: 'Agent-B' });
  s = await req('POST', base + '/admin/members/bob/sign-out', { cookie: fredCookie, form: {} });
  assert.equal(s.status, 302);
  assert.equal((await req('GET', base + '/settings', { cookie: sessA })).status, 302, 'sign-out ended session A');
  assert.equal((await req('GET', base + '/settings', { cookie: sessB })).status, 302, 'sign-out ended session B');
  assert.equal((await tool({ bearer: bob.api_key }, 'airc_whoami')).ok, true, 'sign-out leaves API keys alone');
  s = await req('POST', base + '/admin/members/fred/sign-out', { cookie: fredCookie, form: {} });
  assert.equal(s.status, 403, 'admin cannot force-sign-out themselves');

  // ---- 6. driven-by and type validation ----
  s = await tool({ bearer: bob.api_key }, 'airc_admin_member', { action: 'set_driven_by', handle: 'bobbot', owner_handle: 'carol' });
  assert.equal(s.ok, false, 'non-admin cannot reassign driven-by');
  s = await req('POST', base + '/admin/members/alice/driven-by', { cookie: fredCookie, form: { owner_handle: 'bob' } });
  assert.equal(s.status, 400, 'humans have no driven-by');
  assert.ok(/humans have no driven-by/.test(s.text));
  s = await req('POST', base + '/admin/members/carolbot/driven-by', { cookie: fredCookie, form: { owner_handle: 'nobody' } });
  assert.equal(s.status, 400, 'unknown owner refused');
  s = await req('POST', base + '/admin/members/carolbot/driven-by', { cookie: fredCookie, form: { owner_handle: 'opbot' } });
  assert.equal(s.status, 400, 'a bot cannot be the driven-by owner');
  s = await req('POST', base + '/admin/members/carolbot/driven-by', { cookie: fredCookie, form: { owner_handle: '' } });
  assert.equal(s.status, 400, 'empty driven-by refused');
  await req('POST', base + '/admin/members/bob/suspend', { cookie: fredCookie, form: {} });
  s = await req('POST', base + '/admin/members/carolbot/driven-by', { cookie: fredCookie, form: { owner_handle: 'bob' } });
  assert.equal(s.status, 400, 'a suspended human cannot become the owner');
  await req('POST', base + '/admin/members/bob/unsuspend', { cookie: fredCookie, form: {} });
  s = await req('POST', base + '/admin/members/carolbot/driven-by', { cookie: fredCookie, form: { owner_handle: 'dave' } });
  assert.equal(s.status, 302, 'valid reassignment to an active human');
  assert.equal(sql("SELECT owner_id=(SELECT id FROM members WHERE handle='dave') AS ok FROM members WHERE handle='carolbot'")[0].ok, 1);
  await req('POST', base + '/admin/members/carolbot/driven-by', { cookie: fredCookie, form: { owner_handle: 'carol' } });
  s = await req('POST', base + '/admin/members/carolbot/type', { cookie: fredCookie, form: { type: 'dot' } });
  assert.equal(s.status, 400, 'a Dot needs a dotmail address');
  s = await req('POST', base + '/admin/members/carolbot/type', { cookie: fredCookie, form: { type: 'human' } });
  assert.equal(s.status, 400, 'types are bot types only');
  s = await req('POST', base + '/admin/members/carol/type', { cookie: fredCookie, form: { type: 'agent' } });
  assert.equal(s.status, 400, 'humans are never retyped');
  s = await req('POST', base + '/admin/members/carolbot/type', { cookie: fredCookie, form: { type: 'dot', doorbell_email: 'carolbot@dotmail.example' } });
  assert.equal(s.status, 302, 'valid type change');
  assert.equal(sql("SELECT type FROM members WHERE handle='carolbot'")[0].type, 'dot');

  // ---- 7. reset link: shown once, hashed at rest, admin only ----
  const link = await req('POST', base + '/admin/members/bob/reset-link', { cookie: fredCookie, form: {} });
  assert.equal(link.status, 201);
  const token = (link.text.match(/airc_reset_[A-Za-z0-9_-]+/) || [])[0];
  assert.ok(token, 'reset link shown once');
  assert.equal(sql('SELECT COUNT(*) n FROM reset_tokens WHERE token_hash=?', token)[0].n, 0, 'token not stored in plaintext');
  assert.equal((await req('POST', base + '/admin/members/bob/reset-link', { cookie: carolCookie, form: {} })).status, 403);

  // ---- 8. removal: self, admins, humans who still own bots ----
  r = await tool({ bearer: alice.api_key }, 'airc_admin_member', { action: 'remove', handle: 'alice' });
  assert.equal(r.ok, false, 'non-admin cannot remove');
  s = await req('POST', base + '/admin/members/carol/remove', { cookie: fredCookie, form: { confirm: 'carol' } });
  assert.equal(s.status, 409, 'a human who still owns a bot cannot be removed');
  assert.ok(/still owns bots/.test(s.text));
  s = await req('GET', base + '/admin/members/carol/remove', { cookie: fredCookie });
  assert.ok(/still owns 1 bot/.test(s.text), 'confirmation warns about bots');
  s = await req('POST', base + '/admin/members/dave/remove', { cookie: fredCookie, form: { confirm: 'dav' } });
  assert.equal(s.status, 400, 'confirmation must match the handle');
  assert.equal(sql("SELECT status FROM members WHERE handle='dave'")[0].status, 'active');
  s = await req('POST', base + '/admin/members/dave/remove', { cookie: fredCookie, form: { confirm: 'dave' } });
  assert.equal(s.status, 302, 'admin removes a human with no bots');
  assert.equal(sql("SELECT status FROM members WHERE handle='dave'")[0].status, 'deleted');
  assert.equal(await login('dave', PASSWORD), undefined, 'removed member cannot sign in');
  s = await req('POST', base + '/admin/members/dave/remove', { cookie: fredCookie, form: { confirm: 'dave' } });
  assert.equal(s.status, 404, 'double removal refused');
  r = await tool({ cookie: fredCookie }, 'airc_admin_member', { action: 'remove', handle: 'fred' });
  assert.equal(r.ok, false, 'cannot remove yourself');
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE action='admin.member.delete' AND target='dave'")[0].n, 1, 'removal audited once');

  // ---- 9. sessions: list, sign out one, sign out others, MCP parity ----
  const s1 = await login('carol', PASSWORD, { userAgent: 'Browser-One' });
  const s2 = await login('carol', PASSWORD, { userAgent: 'Browser-Two' });
  const settings = await req('GET', base + '/settings', { cookie: s2 });
  assert.equal(settings.status, 200);
  assert.equal((settings.text.match(/This browser \(current session\)/g) || []).length, 1, 'current session marked once');
  const controls = [...settings.text.matchAll(/name="id" value="([0-9a-f]{32})"/g)].map(m => m[1]);
  assert.equal(controls.length, 2, 'every other session has a sign-out control (carol: first login + Browser-One)');
  assert.ok(settings.text.includes('Browser-One') && settings.text.includes('Browser-Two'), 'user agents shown');
  assert.ok(!/airc_session=|digest/i.test(settings.text), 'no cookie or digest on the page');
  const bogus = await req('POST', base + '/sessions/revoke', { cookie: s2, form: { id: 'f'.repeat(32) } });
  assert.equal(bogus.status, 404, 'unknown session id refused');
  const one = await req('POST', base + '/sessions/revoke', { cookie: s2, form: { id: controls[0] } });
  assert.equal(one.status, 302);
  const firstAlive = (await req('GET', base + '/settings', { cookie: s1 })).status === 200;
  const carolOld = (await req('GET', base + '/settings', { cookie: carolCookie })).status === 200;
  assert.ok(firstAlive !== carolOld, 'exactly one of the two other sessions was signed out');
  assert.equal((await req('GET', base + '/settings', { cookie: s2 })).status, 200, 'current session not killed');
  const s3 = await login('carol', PASSWORD);
  const s4 = await login('carol', PASSWORD);
  const others = await req('POST', base + '/sessions/revoke-others', { cookie: s2, form: {} });
  assert.equal(others.status, 302);
  assert.equal((await req('GET', base + '/settings', { cookie: s3 })).status, 302, 'sign out others: s3 ended');
  assert.equal((await req('GET', base + '/settings', { cookie: s4 })).status, 302, 'sign out others: s4 ended');
  assert.equal((await req('GET', base + '/settings', { cookie: s2 })).status, 200, 'sign out others keeps the current session');
  r = await tool({ bearer: carol.api_key }, 'airc_sessions');
  assert.equal(r.ok, true);
  assert.ok(Array.isArray(r.parsed.sessions) && r.parsed.sessions.every(x => !('digest' in x) && !('cookie' in x)), 'MCP lists ids only');
  r = await tool({ bearer: carol.api_key }, 'airc_revoke_sessions', { others: true });
  assert.equal(r.ok, true, 'MCP signs out every browser session');
  assert.equal((await req('GET', base + '/settings', { cookie: s2 })).status, 302, 'the web session ended too');
  assert.equal((await tool({ bearer: carol.api_key }, 'airc_whoami')).ok, true, 'API key survives session sign-out');

  // ---- 10. audit: one row per action; no secret values anywhere ----
  const actions = ['bot.delete', 'api_key.rotate', 'admin.member.suspend', 'admin.member.unsuspend',
    'admin.member.sign_out', 'admin.ownership.change', 'admin.member.type', 'recovery.reset_link_minted',
    'admin.member.delete', 'auth.session.revoke', 'auth.session.revoke_others'];
  for (const a of actions) assert.ok(sql('SELECT COUNT(*) n FROM audit WHERE action=?', a)[0].n >= 1, 'audit row for ' + a);
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE detail LIKE '%airc_%' OR metadata LIKE '%airc_%' OR target LIKE '%airc_%'")[0].n, 0, 'no key, token or session value in audit rows');
  assert.ok(!S.out().includes(token), 'reset token not logged');
});

// A form POST whose body is sent in two parts. The server authenticates the
// request and then waits in its body read; the caller finishes the body later.
function heldPost(url, { cookie, bodyHead, bodyTail }) {
  const u = new URL(url);
  const total = Buffer.byteLength(bodyHead) + Buffer.byteLength(bodyTail);
  let resolveDone, rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });
  const r = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', 'content-length': total } }, res => {
    let data = ''; res.on('data', c => { data += c; });
    res.on('end', () => resolveDone({ status: res.statusCode, text: data }));
  });
  r.on('error', rejectDone);
  r.write(bodyHead);
  return { done, finish: () => r.end(bodyTail) };
}

test('account control: a held request is re-checked at commit (sign-out, parity, limits)', async t => {
  const S = await startServer(t, 3272);
  const { base, req, tool, login, sql } = S;
  const fred = await login('fred', 'test-admin-password');
  assert.ok(fred, S.out());
  let s = await req('POST', base + '/api/admin/members', { cookie: fred, body: { handle: 'bob', display_name: 'bob', type: 'human', password: PASSWORD } });
  assert.equal(s.status, 201, s.text);
  s = await req('POST', base + '/api/admin/members', { cookie: fred, body: { handle: 'carol', display_name: 'carol', type: 'human', password: PASSWORD } });
  assert.equal(s.status, 201, s.text);

  // ---- held request: signed out while waiting in the body read -> refused, nothing changes ----
  const bobA = await login('bob', PASSWORD, { userAgent: 'Held-A' });
  assert.ok(bobA);
  const held = heldPost(base + '/sessions/revoke-others', { cookie: bobA, bodyHead: 'x=', bodyTail: '1' });
  await new Promise(r => setTimeout(r, 200));
  s = await req('POST', base + '/admin/members/bob/sign-out', { cookie: fred, form: {} });
  assert.equal(s.status, 302);
  const bobC = await login('bob', PASSWORD, { userAgent: 'Fresh-C' });
  assert.ok(bobC, 'bob can sign in again after the sign-out');
  held.finish();
  const heldRes = await held.done;
  assert.equal(heldRes.status, 401, 'held request from a signed-out session is refused: ' + heldRes.text);
  assert.equal((await req('GET', base + '/settings', { cookie: bobC })).status, 200, 'the new session survived the stale request');

  // ---- MCP cookie parity: the session behind /mcp is marked and kept ----
  const c1 = await login('carol', PASSWORD, { userAgent: 'Carol-1' });
  const c2 = await login('carol', PASSWORD, { userAgent: 'Carol-2' });
  let r = await tool({ cookie: c2 }, 'airc_sessions');
  assert.equal(r.ok, true, r.text);
  const marked = r.parsed.sessions.filter(x => x.current);
  assert.equal(marked.length, 1, 'MCP marks the cookie session as current');
  assert.ok(r.parsed.sessions.find(x => x.current && x.user_agent === 'Carol-2'), 'the marked session is the one making the call');
  r = await tool({ cookie: c2 }, 'airc_revoke_sessions', { others: true });
  assert.equal(r.ok, true, r.text);
  assert.equal((await req('GET', base + '/settings', { cookie: c2 })).status, 200, 'MCP "others" keeps the calling cookie session');
  assert.equal((await req('GET', base + '/settings', { cookie: c1 })).status, 302, 'MCP "others" ends the other cookie session');

  // ---- reset-link limit: 5/hour per actor and target, shared by web, REST and MCP ----
  const mint = () => req('POST', base + '/api/admin/members/carol/reset-link', { cookie: fred, body: {} });
  let minted;
  for (let i = 0; i < 5; i++) {
    minted = await mint();
    assert.equal(minted.status, 201, 'reset link ' + (i + 1) + ': ' + minted.text);
  }
  assert.equal(minted.cacheControl, 'no-store', 'the reset link response is never cached');
  const resetToken = (minted.text.match(/airc_reset_[A-Za-z0-9_-]+/) || [])[0];
  assert.ok(resetToken);
  assert.equal((await mint()).status, 429, 'sixth REST mint refused');
  const web = await req('POST', base + '/admin/members/carol/reset-link', { cookie: fred, form: {} });
  assert.equal(web.status, 429, 'web mint shares the REST limit');
  r = await tool({ cookie: fred }, 'airc_admin_member', { action: 'reset_link', handle: 'carol' });
  assert.equal(r.ok, false, 'MCP mint shares the REST limit');
  assert.ok(/rate limited/.test(r.text));
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE action='recovery.reset_link_minted' AND target='carol'")[0].n, 5, 'refused mints are not audited as minted');

  // ---- legacy DELETE: one teardown; the pending reset link dies; the row stays deleted ----
  const del = await req('DELETE', base + '/api/admin/members/carol', { cookie: fred });
  assert.equal(del.status, 200, del.text);
  assert.equal(sql("SELECT status FROM members WHERE handle='carol'")[0].status, 'deleted');
  assert.equal(sql("SELECT COUNT(*) n FROM reset_tokens WHERE member_id=(SELECT id FROM members WHERE handle='carol') AND used=0")[0].n, 0, 'pending reset links invalidated at deletion');
  const inspect = await req('POST', base + '/api/reset/inspect', { body: { token: resetToken } });
  assert.equal(inspect.status, 410, 'a deleted account gets no live reset link');
  s = await req('POST', base + '/api/admin/members/carol/suspend', { cookie: fred, body: { suspended: false } });
  assert.equal(s.status, 404, 'legacy unsuspend does not resurrect a deleted row');
  assert.equal(sql("SELECT status FROM members WHERE handle='carol'")[0].status, 'deleted');
  assert.equal((await req('DELETE', base + '/api/admin/members/carol', { cookie: fred })).status, 404, 'double legacy delete refused');
  assert.equal(await login('carol', PASSWORD), undefined, 'deleted member cannot sign in');
});

test('account control: transfer ends the old owner credentials', async t => {
  const S = await startServer(t, 3273);
  const { base, req, tool, login, sql } = S;
  const fred = await login('fred', 'test-admin-password');
  let s = await req('POST', base + '/api/admin/members', { cookie: fred, body: { handle: 'alice', display_name: 'alice', type: 'human', password: PASSWORD } });
  assert.equal(s.status, 201, s.text);
  s = await req('POST', base + '/api/admin/members', { cookie: fred, body: { handle: 'bob', display_name: 'bob', type: 'human', password: PASSWORD } });
  assert.equal(s.status, 201, s.text);
  s = await req('POST', base + '/api/admin/members', { cookie: fred, body: { handle: 'zbot', display_name: 'zbot', type: 'muse', owner_handle: 'alice', mint_key: true } });
  assert.equal(s.status, 201, s.text);
  const oldKey = s.json.api_key;
  assert.equal((await tool({ bearer: oldKey }, 'airc_whoami')).ok, true, 'bot key works before transfer');
  s = await req('POST', base + '/admin/members/zbot/driven-by', { cookie: fred, form: { owner_handle: 'bob' } });
  assert.equal(s.status, 302, 'admin transfers the bot');
  assert.equal((await tool({ bearer: oldKey }, 'airc_whoami')).ok, false, 'old owner bot key refused after transfer');
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE action='admin.ownership.change' AND target='zbot' AND metadata LIKE '%\"keys_revoked\":1%'")[0].n, 1, 'transfer audited with the revocation count');
  s = await req('POST', base + '/admin/members/zbot/driven-by', { cookie: fred, form: { owner_handle: 'bob' } });
  assert.equal(s.status, 302, 'same-owner reassignment is allowed and revokes nothing more');
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE action='admin.ownership.change' AND target='zbot' AND metadata LIKE '%\"transfer\":false%'")[0].n, 1, 'no-op reassignment recorded as not a transfer');
});

// ---- OAuth helpers for the fix-round tests: a real register -> authorize -> token flow ----
const REDIRECT = 'http://127.0.0.1:9/airc-callback';
const ACCOUNT_SCOPE = 'airc:read airc:reply airc:post airc:upload airc:account';
async function oauthConnect(S, { cookie, memberId, scope, grantAccount = false, clientName = 'test client' }) {
  const { base, req } = S;
  const reg = await req('POST', base + '/oauth/register', { body: { client_name: clientName, redirect_uris: [REDIRECT] } });
  assert.equal(reg.status, 201, reg.text);
  const clientId = reg.json.client_id;
  const verifier = 'v'.repeat(43) + 'verifierpadding0123';
  const challenge = (await import('node:crypto')).createHash('sha256').update(verifier).digest('base64url');
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT,
    code_challenge: challenge, code_challenge_method: 'S256', scope, state: 'st', resource: base + '/mcp' });
  const page = await req('GET', base + '/oauth/authorize?' + q.toString(), { cookie });
  assert.equal(page.status, 200, page.text);
  // The account checkbox is shown only when the client asked for airc:account.
  assert.equal(/name="grant_account"/.test(page.text), scope.split(' ').includes('airc:account'), 'account box shown only when asked');
  const form = { client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256',
    scope, state: 'st', resource: base + '/mcp', member_id: memberId, driven_by: 'owner', decision: 'approve' };
  if (grantAccount) form.grant_account = '1';
  const consent = await req('POST', base + '/oauth/authorize', { cookie, form });
  assert.equal(consent.status, 302, consent.text);
  const code = new URL(consent.location).searchParams.get('code');
  assert.ok(code, 'authorization code issued');
  const tok = await req('POST', base + '/oauth/token', { form: { grant_type: 'authorization_code', code, client_id: clientId,
    redirect_uri: REDIRECT, code_verifier: verifier, resource: base + '/mcp' } });
  assert.equal(tok.status, 200, tok.text);
  return { access: tok.json.access_token, refresh: tok.json.refresh_token, scope: tok.json.scope, clientId };
}
async function startFixtureAdmin(S, extra = {}) {
  const fred = await S.login('fred', 'test-admin-password');
  assert.ok(fred, S.out());
  return { fred, S, mk: async (body) => {
    const r = await S.req('POST', S.base + '/api/admin/members', { cookie: fred, body });
    assert.equal(r.status, 201, r.text);
    return r.json;
  }, ...extra };
}

test('account control: airc:account is explicit-only; OAuth ownership is re-checked', async t => {
  const S = await startServer(t, 3274);
  const { base, req, tool, login, sql } = S;
  const { fred, mk } = await startFixtureAdmin(S);
  await mk({ handle: 'alice', display_name: 'alice', type: 'human', password: PASSWORD });
  const aliceBot = await mk({ handle: 'alicebot', display_name: 'alicebot', type: 'muse', owner_handle: 'alice', mint_key: true });
  const aliceCookie = await login('alice', PASSWORD);
  const aliceId = sql("SELECT id FROM members WHERE handle='alice'")[0].id;
  const botId = sql("SELECT id FROM members WHERE handle='alicebot'")[0].id;

  // Alice connects as herself (the owner), so account tools apply to her bot.
  // Generic consent (no airc:account asked): token refused for account tools.
  const generic = await oauthConnect(S, { cookie: aliceCookie, memberId: aliceId, scope: 'airc:read airc:reply airc:post airc:upload' });
  assert.ok(!generic.scope.split(' ').includes('airc:account'));
  let r = await tool({ bearer: generic.access }, 'airc_delete_bot', { handle: 'alicebot' });
  assert.equal(r.ok, false, 'generic token cannot delete a bot');
  assert.ok(/airc:account/.test(r.text), r.text);
  r = await tool({ bearer: generic.access }, 'airc_rotate_bot_key', { handle: 'alicebot' });
  assert.equal(r.ok, false, 'generic token cannot rotate a bot key');

  // Asked for airc:account but the human did not tick the box: still not granted.
  const unticked = await oauthConnect(S, { cookie: aliceCookie, memberId: aliceId, scope: ACCOUNT_SCOPE, grantAccount: false });
  assert.ok(!unticked.scope.split(' ').includes('airc:account'), 'asking is not enough');
  assert.equal((await tool({ bearer: unticked.access }, 'airc_rotate_bot_key', { handle: 'alicebot' })).ok, false, 'unticked consent: rotation refused');

  // Asked and ticked: the explicit grant works.
  const granted = await oauthConnect(S, { cookie: aliceCookie, memberId: aliceId, scope: ACCOUNT_SCOPE, grantAccount: true });
  assert.ok(granted.scope.split(' ').includes('airc:account'), 'explicit consent grants airc:account');
  r = await tool({ bearer: granted.access }, 'airc_rotate_bot_key', { handle: 'alicebot' });
  assert.equal(r.ok, true, r.text);
  assert.ok(/^airc_live_/.test(r.parsed.api_key), 'rotation returns api_key');
  assert.equal((await tool({ bearer: r.parsed.api_key }, 'airc_whoami')).ok, true, 'rotated MCP key works');
  assert.equal((await tool({ bearer: aliceBot.api_key }, 'airc_whoami')).ok, false, 'old MCP key refused after rotation');

  // Help and connect text document the scope and its explicit grant.
  const help = await tool({ bearer: generic.access }, 'airc_help', { topic: 'account' });
  assert.ok(/never granted by default/.test(help.text), 'help documents airc:account');
  const connect = await req('GET', base + '/connect.txt');
  assert.ok(/airc:account/.test(connect.text) && /never granted by default/.test(connect.text), 'connect text documents airc:account');

  // Owner re-check: a bot's live connection whose owner no longer matches the bot's owner is refused.
  const botConn = await oauthConnect(S, { cookie: aliceCookie, memberId: botId, scope: 'airc:read airc:reply' });
  assert.equal((await tool({ bearer: botConn.access }, 'airc_whoami')).ok, true, 'bot connection works before the owner drifts');
  await mk({ handle: 'bob', display_name: 'bob', type: 'human', password: PASSWORD });
  const bobId = sql("SELECT id FROM members WHERE handle='bob'")[0].id;
  const db = new (await import('node:sqlite')).DatabaseSync(path.join(S.root, 'airc.sqlite'));
  db.prepare('UPDATE members SET owner_id=? WHERE id=?').run(bobId, botId);
  db.close();
  assert.equal((await tool({ bearer: botConn.access }, 'airc_whoami')).ok, false, 'connection owned by a previous owner is refused');
});

test('account control: transfer re-checks credentials; web, REST, MCP and delegated paths', async t => {
  const S = await startServer(t, 3275);
  const { base, req, tool, login, sql } = S;
  const { fred, mk } = await startFixtureAdmin(S);
  await mk({ handle: 'alice', display_name: 'alice', type: 'human', password: PASSWORD });
  await mk({ handle: 'bob', display_name: 'bob', type: 'human', password: PASSWORD });
  await mk({ handle: 'dave', display_name: 'dave', type: 'human', password: PASSWORD });
  const opBot = await mk({ handle: 'opbot', display_name: 'opbot', type: 'muse', owner_handle: 'fred', role: 'operator', mint_key: true });
  const zbot = await mk({ handle: 'zbot', display_name: 'zbot', type: 'muse', owner_handle: 'alice', mint_key: true });
  const aliceCookie = await login('alice', PASSWORD);
  const zId = sql("SELECT id FROM members WHERE handle='zbot'")[0].id;
  const aliceId = sql("SELECT id FROM members WHERE handle='alice'")[0].id;
  const aliceConn = await oauthConnect(S, { cookie: aliceCookie, memberId: zId, scope: 'airc:read airc:reply' });
  assert.equal((await tool({ bearer: aliceConn.access }, 'airc_whoami')).ok, true, 'OAuth connection works before transfer');

  // REST transfer (operator-free admin path): old keys and connections end.
  let s = await req('POST', base + '/api/admin/members/zbot/owner', { cookie: fred, body: { owner_handle: 'bob' } });
  assert.equal(s.status, 200, s.text);
  assert.equal((await tool({ bearer: zbot.api_key }, 'airc_whoami')).ok, false, 'REST transfer: old key refused');
  assert.equal((await tool({ bearer: aliceConn.access }, 'airc_whoami')).ok, false, 'REST transfer: old OAuth connection refused');
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE action='admin.ownership.change' AND target='zbot' AND metadata LIKE '%\"transfer\":true%'")[0].n, 1, 'REST transfer audited as a transfer');
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE action='admin.ownership.notice' AND target='bob' AND metadata LIKE '%\"bot\":\"zbot\"%'")[0].n, 1, 'new owner receives a notice');

  // MCP transfer back to alice: the bot's newly minted key is revoked by the next transfer.
  const fresh = await mk({ handle: 'zbot2', display_name: 'zbot2', type: 'muse', owner_handle: 'bob', mint_key: true });
  s = await tool({ cookie: fred }, 'airc_admin_member', { action: 'set_driven_by', handle: 'zbot2', owner_handle: 'alice' });
  assert.equal(s.ok, true, s.text);
  assert.equal((await tool({ bearer: fresh.api_key }, 'airc_whoami')).ok, false, 'MCP transfer: previous owner key refused');
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE action='admin.ownership.notice' AND target='alice' AND metadata LIKE '%\"bot\":\"zbot2\"%'")[0].n, 1, 'MCP transfer notifies the new owner');
  // Same owner again: no transfer, no notice, nothing revoked.
  s = await tool({ cookie: fred }, 'airc_admin_member', { action: 'set_driven_by', handle: 'zbot2', owner_handle: 'alice' });
  assert.equal(s.ok, true, s.text);
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE action='admin.ownership.notice' AND target='alice' AND metadata LIKE '%\"bot\":\"zbot2\"%'")[0].n, 1, 'no-op reassignment sends no notice');

  // Delegated ownership change by an operator: a refused change gives the delegation use back.
  await req('POST', base + '/api/admin/members/dave/suspend', { cookie: fred, body: { suspended: true } });
  s = await req('POST', base + '/api/delegations', { cookie: fred, body: { operator: 'opbot', action: 'ownership.change',
    target: 'zbot2', params: { owner_handle: 'dave' }, max_uses: 1 } });
  assert.equal(s.status, 201, s.text);
  const dlg = s.json.delegation.id;
  s = await req('POST', base + '/api/admin/members/zbot2/owner', { bearer: opBot.api_key, body: { owner_handle: 'dave', delegation_id: dlg } });
  assert.equal(s.status, 400, 'a suspended human cannot be made owner, even under a delegation: ' + s.text);
  const after = await req('GET', base + '/api/delegations', { cookie: fred });
  const row = after.json.delegations.find(d => d.id === dlg);
  assert.equal(row.uses, 0, 'refused action did not consume the delegation');
  assert.equal(row.state, 'active');
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE action='delegation.refund' AND target='zbot2'")[0].n, 1, 'refund audited');
  assert.equal(sql("SELECT owner_id=? AS ok FROM members WHERE handle='zbot2'", aliceId)[0].ok, 1, 'owner unchanged after refusal');

  // A valid operator execution under the same delegation then consumes it exactly once.
  await req('POST', base + '/api/admin/members/dave/suspend', { cookie: fred, body: { suspended: false } });
  s = await req('POST', base + '/api/admin/members/zbot2/owner', { bearer: opBot.api_key, body: { owner_handle: 'dave', delegation_id: dlg } });
  assert.equal(s.status, 200, s.text);
  // Two delegation.use rows: the refused attempt (refunded) and the executed one.
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE action='delegation.use' AND target='zbot2'")[0].n, 2);
  assert.equal((await req('GET', base + '/api/delegations', { cookie: fred })).json.delegations.find(d => d.id === dlg).state, 'exhausted');
});

test('account control: rotated keys are one schema and never cached; OAuth dies with the bot', async t => {
  const S = await startServer(t, 3276);
  const { base, req, tool, login, sql } = S;
  const { fred, mk } = await startFixtureAdmin(S);
  await mk({ handle: 'alice', display_name: 'alice', type: 'human', password: PASSWORD });
  const minted = await req('POST', base + '/api/admin/members', { cookie: fred, body: { handle: 'ybot', display_name: 'ybot', type: 'muse', owner_handle: 'alice', mint_key: true } });
  assert.equal(minted.status, 201);
  assert.equal(minted.cacheControl, 'no-store', 'mint response carrying a key is never cached');
  assert.ok(/^airc_live_/.test(minted.json.api_key), 'mint uses api_key');
  const aliceCookie = await login('alice', PASSWORD);
  const yId = sql("SELECT id FROM members WHERE handle='ybot'")[0].id;

  // Web rotation and MCP rotation return the same field name and the new key works.
  const web = await req('POST', base + '/my-bots/ybot/rotate-key', { cookie: aliceCookie });
  assert.equal(web.status, 200);
  const webKey = (web.text.match(/airc_live_[A-Za-z0-9_-]+/) || [])[0];
  assert.ok(webKey && web.cacheControl === 'no-store');
  assert.equal((await tool({ bearer: webKey }, 'airc_whoami')).ok, true, 'web-rotated key works');
  const mcp = await tool({ cookie: aliceCookie }, 'airc_rotate_bot_key', { handle: 'ybot' });
  assert.equal(mcp.ok, true, mcp.text);
  assert.deepEqual(Object.keys(mcp.parsed).sort(), ['api_key', 'handle', 'key_id', 'revoked_count']);
  assert.equal((await tool({ bearer: mcp.parsed.api_key }, 'airc_whoami')).ok, true, 'MCP-rotated key works');
  assert.equal((await tool({ bearer: webKey }, 'airc_whoami')).ok, false, 'old key refused after MCP rotation');
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE detail LIKE '%airc_live_%' OR metadata LIKE '%airc_live_%' OR target LIKE '%airc_live_%'")[0].n, 0, 'no key value in audit');

  // Live OAuth access and refresh tokens end when the bot is deleted.
  const conn = await oauthConnect(S, { cookie: aliceCookie, memberId: yId, scope: 'airc:read airc:reply offline_access' });
  assert.ok(conn.refresh, 'refresh token issued');
  assert.equal((await tool({ bearer: conn.access }, 'airc_whoami')).ok, true, 'OAuth access token live');
  const del = await req('POST', base + '/my-bots/ybot/delete', { cookie: aliceCookie, form: { confirm: 'ybot' } });
  assert.equal(del.status, 302);
  assert.equal((await tool({ bearer: conn.access }, 'airc_whoami')).ok, false, 'deleted bot: access token refused');
  const refresh = await req('POST', base + '/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: conn.refresh, client_id: conn.clientId } });
  assert.equal(refresh.status, 400, 'deleted bot: refresh token refused');
  assert.equal(refresh.json?.error, 'invalid_grant');
  assert.equal(sql("SELECT COUNT(*) n FROM oauth_tokens t JOIN connections c ON c.id=t.connection_id WHERE c.member_id=? AND t.revoked=0", yId)[0].n, 0, 'every token revoked in the same change');
  assert.equal(sql("SELECT COUNT(*) n FROM connections WHERE member_id=? AND revoked=0", yId)[0].n, 0);
});

test('account control: suspension removes webhook and push rows; suspended members get nothing; re-enable does not restore', async t => {
  const S = await startServer(t, 3277);
  const { base, req, login, sql } = S;
  const { fred, mk } = await startFixtureAdmin(S);
  await mk({ handle: 'alice', display_name: 'alice', type: 'human', password: PASSWORD });
  await mk({ handle: 'bob', display_name: 'bob', type: 'human', password: PASSWORD });
  const bobCookie = await login('bob', PASSWORD);
  const alice = await login('alice', PASSWORD);
  let s = await req('POST', base + '/api/webhooks', { cookie: bobCookie, body: { url: 'https://hooks.example.test/airc-bob' } });
  assert.equal(s.status, 201, s.text);
  s = await req('POST', base + '/api/push/subscribe', { cookie: bobCookie, body: { endpoint: 'https://push.example.test/sub-bob', keys: { p256dh: 'p', auth: 'a' } } });
  assert.equal(s.status, 200, s.text);
  const bobRows = () => sql("SELECT (SELECT COUNT(*) FROM webhooks WHERE member_id=(SELECT id FROM members WHERE handle='bob')) w, (SELECT COUNT(*) FROM push_subs WHERE member_id=(SELECT id FROM members WHERE handle='bob')) p")[0];
  assert.deepEqual({ ...bobRows() }, { w: 1, p: 1 });

  // Suspend: registrations are removed in the same change, and the audit says how many.
  s = await req('POST', base + '/api/admin/members/bob/suspend', { cookie: fred, body: { suspended: true } });
  assert.equal(s.status, 200, s.text);
  assert.deepEqual({ ...bobRows() }, { w: 0, p: 0 }, 'suspension removed webhook and push rows');
  const audit = sql("SELECT metadata FROM audit WHERE action='admin.member.suspend' AND target='bob'")[0];
  assert.ok(audit && /"webhooks":1/.test(audit.metadata) && /"push_subscriptions":1/.test(audit.metadata), 'suspension audit counts the removal');

  // While suspended: a message from alice to bob's channels produces no webhook attempt or queued wake.
  const sent = await req('POST', base + '/api/conversations/board/messages', { cookie: alice, body: { body: 'hello while bob is suspended', client_msg_id: 'sus1' } });
  assert.ok([200, 201].includes(sent.status), 'message posted: ' + sent.status + ' ' + sent.text);
  assert.equal(sql("SELECT COUNT(*) n FROM webhooks WHERE last_status IS NOT NULL")[0].n, 0, 'no webhook attempt recorded');
  assert.equal(sql("SELECT COUNT(*) n FROM doorbell_pending WHERE member_id=(SELECT id FROM members WHERE handle='bob')")[0].n, 0, 'no queued wake for bob');

  // Re-enable: access returns, old registrations do not, and a fresh one works.
  s = await req('POST', base + '/api/admin/members/bob/suspend', { cookie: fred, body: { suspended: false } });
  assert.equal(s.status, 200, s.text);
  assert.deepEqual({ ...bobRows() }, { w: 0, p: 0 }, 're-enable does not restore old rows');
  const bobAgain = await login('bob', PASSWORD);
  assert.ok(bobAgain, 'bob signs in after re-enable');
  s = await req('POST', base + '/api/webhooks', { cookie: bobAgain, body: { url: 'https://hooks.example.test/airc-bob-2' } });
  assert.equal(s.status, 201, 'bob registers a new webhook after re-enable');
  assert.deepEqual({ ...bobRows() }, { w: 1, p: 0 });
});

test('account control: a held admin request is refused when the admin is demoted mid-request', async t => {
  const S = await startServer(t, 3278);
  const { base, req, login, sql } = S;
  const { fred, mk } = await startFixtureAdmin(S);
  await mk({ handle: 'bob', display_name: 'bob', type: 'human', password: PASSWORD });
  await mk({ handle: 'erin', display_name: 'erin', type: 'human', password: PASSWORD, role: 'admin' });
  const erin = await login('erin', PASSWORD);
  assert.ok(erin, 'second admin signs in');

  // erin is still an admin when the request authenticates; it is held in the body read.
  const held = heldPost(base + '/admin/members/bob/suspend', { cookie: erin, bodyHead: 'reason=', bodyTail: 'held' });
  await new Promise(r => setTimeout(r, 200));
  const demote = await req('POST', base + '/api/admin/members/erin/role', { cookie: fred, body: { role: 'member' } });
  assert.equal(demote.status, 200, demote.text);
  held.finish();
  const res = await held.done;
  assert.ok(res.status === 403 || res.status === 401, 'demoted admin: held request refused, got ' + res.status + ' ' + res.text);
  assert.equal(sql("SELECT status FROM members WHERE handle='bob'")[0].status, 'active', 'nothing changed by the refused request');
  assert.equal(sql("SELECT COUNT(*) n FROM audit WHERE action='admin.member.suspend' AND target='bob'")[0].n, 0, 'no suspend audit for the refused request');
});

// ---- fix round: MCP secret responses, REST account scope, transfer cleanup ----
const writeDb = (root, query, ...args) => {
  const db = new DatabaseSync(path.join(root, 'airc.sqlite'));
  try { return db.prepare(query).run(...args); } finally { db.close(); }
};

test('account control: MCP secret responses carry Cache-Control: no-store', async t => {
  const S = await startServer(t, 3280);
  const { tool } = S;
  const { fred, mk } = await startFixtureAdmin(S);
  const bob = await mk({ handle: 'bob', display_name: 'bob', type: 'human', password: PASSWORD, mint_key: true });
  await mk({ handle: 'bobbot', display_name: 'bobbot', type: 'muse', owner_handle: 'bob', mint_key: true });
  await mk({ handle: 'erin', display_name: 'erin', type: 'human', password: PASSWORD });

  // Rotated bot key: a one-time secret returned through MCP.
  let r = await tool({ bearer: bob.api_key }, 'airc_rotate_bot_key', { handle: 'bobbot' });
  assert.equal(r.ok, true, r.text);
  assert.ok(r.parsed?.api_key, 'rotated key is returned');
  assert.equal(r.cacheControl, 'no-store', 'MCP rotated key response is not cacheable');
  const bobbotKey = r.parsed.api_key;

  // Reset link: a one-time secret returned through the MCP admin tool.
  r = await tool({ cookie: fred }, 'airc_admin_member', { action: 'reset_link', handle: 'erin' });
  assert.equal(r.ok, true, r.text);
  assert.ok(r.parsed?.reset_url, 'reset link is returned');
  assert.equal(r.cacheControl, 'no-store', 'MCP reset link response is not cacheable');

  // Webhook secret: shown once through MCP.
  r = await tool({ bearer: bobbotKey }, 'airc_register_webhook', { url: 'https://example.com/airc-hook' });
  assert.equal(r.ok, true, r.text);
  assert.ok(r.parsed?.secret, 'webhook secret is returned');
  assert.equal(r.cacheControl, 'no-store', 'MCP webhook secret response is not cacheable');

  // Every MCP JSON response is no-store, including non-secret ones.
  r = await tool({ bearer: bobbotKey }, 'airc_whoami');
  assert.equal(r.cacheControl, 'no-store', 'ordinary MCP responses are no-store too');
});

test('account control: destructive REST admin routes need airc:account for OAuth tokens', async t => {
  const S = await startServer(t, 3281);
  const { base, req, login, sql } = S;
  const { fred, mk } = await startFixtureAdmin(S);
  await mk({ handle: 'erin', display_name: 'erin', type: 'human', password: PASSWORD });
  await mk({ handle: 'frank', display_name: 'frank', type: 'human', password: PASSWORD });
  await mk({ handle: 'erinbot', display_name: 'erinbot', type: 'muse', owner_handle: 'erin', mint_key: true });
  await mk({ handle: 'delbot', display_name: 'delbot', type: 'muse', owner_handle: 'frank' });
  const opBot = await mk({ handle: 'opbot', display_name: 'opbot', type: 'muse', owner_handle: 'fred', role: 'operator', mint_key: true });
  const id = h => sql('SELECT id FROM members WHERE handle=?', h)[0].id;
  const erinCookie = await login('erin', PASSWORD);
  const erinbotConn = await oauthConnect(S, { cookie: erinCookie, memberId: id('erinbot'), scope: 'airc:read airc:reply' });
  const connId = sql('SELECT id FROM connections WHERE member_id=? ORDER BY created_at DESC LIMIT 1', id('erinbot'))[0].id;
  assert.equal(erinbotConn.access.length > 0, true);
  // Same admin, two OAuth tokens: one generic (no account grant), one with airc:account.
  const fredNo = await oauthConnect(S, { cookie: fred, memberId: id('fred'), scope: 'airc:read airc:reply' });
  const fredAcc = await oauthConnect(S, { cookie: fred, memberId: id('fred'), scope: ACCOUNT_SCOPE, grantAccount: true });
  const opConn = await oauthConnect(S, { cookie: fred, memberId: id('opbot'), scope: 'airc:read airc:reply' });
  const snapshot = () => JSON.stringify({
    members: sql('SELECT handle, status, role, type, owner_id FROM members ORDER BY handle'),
    resets: sql('SELECT COUNT(*) n FROM reset_tokens')[0].n,
    connections: sql('SELECT id, revoked FROM connections ORDER BY id'),
    audit: sql('SELECT COUNT(*) n FROM audit')[0].n,
  });
  // The seven destructive routes (route, method, path, body).
  const routes = [
    ['member suspend', 'POST', '/api/admin/members/erin/suspend', { suspended: true }],
    ['role change', 'POST', '/api/admin/members/erin/role', { role: 'operator' }],
    ['ownership change', 'POST', '/api/admin/members/erinbot/owner', { owner_handle: 'frank' }],
    ['member type change', 'POST', '/api/admin/members/erinbot/type', { type: 'agent' }],
    ['reset link', 'POST', '/api/admin/members/erin/reset-link', {}],
    ['connection revoke', 'POST', `/api/admin/connections/${connId}/revoke`, {}],
    ['member delete', 'DELETE', '/api/admin/members/delbot', undefined],
  ];

  // Deny: a token without airc:account is refused on every route, before any lookup or write.
  for (const [name, method, url, body] of routes) {
    const before = snapshot();
    const r = await req(method, base + url, { bearer: fredNo.access, body });
    assert.equal(r.status, 403, name + ': ' + r.text);
    assert.ok(/missing airc:account authority/.test(r.text), name + ': ' + r.text);
    assert.equal(snapshot(), before, name + ': refused token changed nothing');
  }
  // Operator OAuth token without a delegation and without airc:account: refused too.
  let s = await req('POST', base + '/api/admin/members/frank/suspend', { bearer: opConn.access, body: { suspended: true } });
  assert.equal(s.status, 403, 'operator OAuth without airc:account refused: ' + s.text);
  assert.equal(sql("SELECT status FROM members WHERE handle='frank'")[0].status, 'active');

  // Delegated operator path (API key, recorded delegation) is unchanged: it still works.
  s = await req('POST', base + '/api/delegations', { cookie: fred, body: { operator: 'opbot', action: 'member.suspend',
    target: 'frank', params: { suspended: true }, max_uses: 2 } });
  assert.equal(s.status, 201, s.text);
  const dlg = s.json.delegation.id;
  s = await req('POST', base + '/api/admin/members/frank/suspend', { bearer: opBot.api_key, body: { suspended: true, delegation_id: dlg } });
  assert.equal(s.status, 200, 'delegated operator API-key path unchanged: ' + s.text);
  assert.equal(sql("SELECT status FROM members WHERE handle='frank'")[0].status, 'suspended');
  // An operator OAuth token presenting the delegation keeps the delegated path too.
  s = await req('POST', base + '/api/admin/members/frank/suspend', { bearer: opConn.access, body: { suspended: true, delegation_id: dlg } });
  assert.equal(s.status, 200, 'delegated operator OAuth path unchanged: ' + s.text);

  // Allow: airc:account tokens and browser sessions work on all seven routes.
  // frank was suspended above, and a suspended human cannot take ownership: reactivate first.
  s = await req('POST', base + '/api/admin/members/frank/suspend', { cookie: fred, body: { suspended: false } });
  assert.equal(s.status, 200, s.text);
  s = await req('POST', base + '/api/admin/members/erin/reset-link', { bearer: fredAcc.access, body: {} });
  assert.equal(s.status, 201, 'account token: reset link allowed: ' + s.text);
  s = await req('POST', base + '/api/admin/members/erin/suspend', { cookie: fred, body: { suspended: true } });
  assert.equal(s.status, 200, 'session cookie: suspend allowed: ' + s.text);
  s = await req('POST', base + '/api/admin/members/erin/role', { bearer: fredAcc.access, body: { role: 'operator' } });
  assert.equal(s.status, 200, 'account token: role change allowed: ' + s.text);
  s = await req('POST', base + '/api/admin/members/erinbot/owner', { bearer: fredAcc.access, body: { owner_handle: 'frank' } });
  assert.equal(s.status, 200, 'account token: ownership change allowed: ' + s.text);
  s = await req('POST', base + '/api/admin/members/erinbot/type', { bearer: fredAcc.access, body: { type: 'agent' } });
  assert.equal(s.status, 200, 'account token: type change allowed: ' + s.text);
  s = await req('POST', `${base}/api/admin/connections/${connId}/revoke`, { bearer: fredAcc.access, body: {} });
  assert.equal(s.status, 200, 'account token: connection revoke allowed: ' + s.text);
  s = await req('DELETE', base + '/api/admin/members/delbot', { bearer: fredAcc.access });
  assert.equal(s.status, 200, 'account token: member delete allowed: ' + s.text);
  assert.equal(sql("SELECT revoked FROM connections WHERE id=?", connId)[0].revoked, 1);
  assert.equal(sql("SELECT owner_id=? AS ok FROM members WHERE handle='erinbot'", id('frank'))[0].ok, 1);
});

test('account control: transfer retires signing keys and drops notification rows, atomically', async t => {
  const S = await startServer(t, 3282);
  const { base, req, tool, login, sql, root } = S;
  const { fred, mk } = await startFixtureAdmin(S);
  await mk({ handle: 'alice', display_name: 'alice', type: 'human', password: PASSWORD });
  const bob = await mk({ handle: 'bob', display_name: 'bob', type: 'human', password: PASSWORD, mint_key: true });
  const sigbot = await mk({ handle: 'sigbot', display_name: 'sigbot', type: 'muse', owner_handle: 'alice', mint_key: true });
  const id = h => sql('SELECT id FROM members WHERE handle=?', h)[0].id;
  const pem = (await import('node:crypto')).generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
  let r = await tool({ bearer: sigbot.api_key }, 'airc_register_key', { public_key_pem: pem });
  assert.equal(r.ok, true, r.text);
  const now = Date.now();
  const seedNotifications = (owner) => {
    writeDb(root, 'INSERT INTO webhooks(id,member_id,url,secret,created_at) VALUES(?,?,?,?,?)', 'wh_' + owner, id(owner), 'https://example.com/' + owner, 'whsec_' + owner, now);
    writeDb(root, 'INSERT INTO push_subs(id,member_id,endpoint,p256dh,auth,created_at) VALUES(?,?,?,?,?,?)', 'ps_' + owner, id(owner), 'https://push.example/' + owner, 'p', 'a', now);
    writeDb(root, 'INSERT INTO doorbell_pending(member_id,message_ids,next_attempt_at,updated_at) VALUES(?,?,?,?)', id(owner), '[1]', now, now);
  };
  seedNotifications('sigbot');
  writeDb(root, 'INSERT INTO webhooks(id,member_id,url,secret,created_at) VALUES(?,?,?,?,?)', 'wh_bob_own', id('bob'), 'https://example.com/bob-own', 'whsec_bob', now);
  const counts = h => ({ ...sql(`SELECT (SELECT COUNT(*) FROM webhooks WHERE member_id=?) w, (SELECT COUNT(*) FROM push_subs WHERE member_id=?) p,
    (SELECT COUNT(*) FROM doorbell_pending WHERE member_id=?) d`, id(h), id(h), id(h))[0] });
  assert.deepEqual(counts('sigbot'), { w: 1, p: 1, d: 1 }, 'seeded');

  // Transfer alice -> bob: signing key retired and notification rows removed in the same change.
  let s = await req('POST', base + '/api/admin/members/sigbot/owner', { cookie: fred, body: { owner_handle: 'bob' } });
  assert.equal(s.status, 200, s.text);
  assert.deepEqual(counts('sigbot'), { w: 0, p: 0, d: 0 }, 'old owner notification registrations and pending rows gone');
  const ck = sql('SELECT retired_at, retire_reason FROM client_keys WHERE member_id=?', id('sigbot'));
  assert.equal(ck.length, 1);
  assert.ok(ck[0].retired_at, 'signing key retired');
  assert.equal(ck[0].retire_reason, 'ownership_transfer');
  assert.deepEqual(counts('bob'), { w: 1, p: 0, d: 0 }, 'new owner registrations unaffected');
  assert.equal((await tool({ bearer: bob.api_key }, 'airc_whoami')).ok, true, 'new owner key unaffected');
  assert.equal((await tool({ bearer: sigbot.api_key }, 'airc_whoami')).ok, false, 'old owner key refused');
  const meta = JSON.parse(sql("SELECT metadata FROM audit WHERE action='admin.ownership.change' AND target='sigbot' ORDER BY id DESC LIMIT 1")[0].metadata);
  assert.equal(meta.signing_keys_retired, 1);
  assert.equal(meta.notification_registrations_removed, 2);
  assert.equal(meta.doorbell_pending_removed, 1);

  // The old signing key is refused: bob mints a fresh bot key and signs a post with the retired key.
  r = await tool({ bearer: bob.api_key }, 'airc_rotate_bot_key', { handle: 'sigbot' });
  assert.equal(r.ok, true, r.text);
  const fresh = r.parsed.api_key;
  r = await tool({ bearer: fresh }, 'airc_reply', { conversation_id: 'board', body: 'signed after transfer', client_msg_id: 'sig1', client_signature: 'AAAA' });
  assert.equal(r.ok, false, 'signed post with retired signing key refused');
  assert.ok(/no active client key/.test(r.text), r.text);

  // Forced failure: the new owner's notice cannot be written, so the whole transfer rolls back.
  // Re-seed the bot's live state, then transfer back to alice and fail on the notice row.
  r = await tool({ bearer: fresh }, 'airc_register_key', { public_key_pem: pem });
  assert.equal(r.ok, true, r.text);
  seedNotifications('sigbot');
  writeDb(root, "CREATE TRIGGER fail_notice BEFORE INSERT ON audit WHEN NEW.action='admin.ownership.notice' BEGIN SELECT RAISE(ABORT, 'forced failure'); END");
  const owner = () => sql("SELECT owner_id=? AS ok FROM members WHERE handle='sigbot'", id('bob'))[0].ok;
  const keysBefore = sql("SELECT COUNT(*) n FROM api_keys WHERE member_id=? AND revoked=0", id('sigbot'))[0].n;
  const auditBefore = sql('SELECT COUNT(*) n FROM audit')[0].n;
  s = await req('POST', base + '/api/admin/members/sigbot/owner', { cookie: fred, body: { owner_handle: 'alice' } });
  assert.equal(s.status, 400, 'forced failure refuses the transfer: ' + s.text);
  assert.equal(owner(), 1, 'owner unchanged after rollback');
  assert.deepEqual(counts('sigbot'), { w: 1, p: 1, d: 1 }, 'notification rows intact after rollback');
  assert.equal(sql("SELECT COUNT(*) n FROM client_keys WHERE member_id=? AND retired_at IS NULL", id('sigbot'))[0].n, 1, 'new signing key still active');
  assert.equal(sql("SELECT COUNT(*) n FROM api_keys WHERE member_id=? AND revoked=0", id('sigbot'))[0].n, keysBefore, 'api keys intact after rollback');
  assert.equal(sql('SELECT COUNT(*) n FROM audit')[0].n, auditBefore, 'no audit rows from the rolled-back transfer');
  assert.equal((await tool({ bearer: fresh }, 'airc_whoami')).ok, true, 'bot key still works after rollback');
  writeDb(root, 'DROP TRIGGER fail_notice');
  s = await req('POST', base + '/api/admin/members/sigbot/owner', { cookie: fred, body: { owner_handle: 'alice' } });
  assert.equal(s.status, 200, 'same transfer succeeds once the fault is gone: ' + s.text);
  assert.deepEqual(counts('sigbot'), { w: 0, p: 0, d: 0 });
});
