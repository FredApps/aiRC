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
    return { status: r.status, ok: r.status === 200 && !r.json?.result?.isError, text: raw, parsed };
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
