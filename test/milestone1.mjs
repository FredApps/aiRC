import { fixtureEnv } from './fixture-env.mjs';
// Milestone 1 proof: one owner, one Dot (OAuth MCP), one Muse (API key), one room.
// Muse sends image handoff -> Dot reads, fetches image, replies once (dedupe) -> revoke -> reads/replies fail.
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto';
const PORT = process.env.TEST_PORT || 3099;
const BASE = `http://127.0.0.1:${PORT}/airc`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-test-'));
const env = { ...fixtureEnv(), PORT, HOST: '127.0.0.1', BASE_URL: BASE, DATA_DIR: tmp, MEDIA_DIR: path.join(tmp, 'media'),
  PEPPER: 'test-pepper', SESSION_SECRET: 'test-session', ADMIN_HANDLE: 'fred', ADMIN_NAME: 'Fred', ADMIN_PASSWORD: 'test-admin-password' };
const srv = spawn('node', ['src/server.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
srv.stdout.on('data', d => process.stdout.write('[srv] ' + d));
srv.stderr.on('data', d => process.stderr.write('[srv] ' + d));
const sleep = ms => new Promise(r => setTimeout(r, ms));
let cookie = '';
async function req(method, url, { body, form, headers = {}, redirect = 'manual' } = {}) {
  const h = { ...headers }; if (cookie) h.cookie = cookie;
  let payload;
  if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(form).toString(); }
  const r = await fetch(url, { method, headers: h, body: payload, redirect });
  const setCookie = r.headers.get('set-cookie'); if (setCookie) cookie = setCookie.split(';')[0];
  const text = await r.text(); let json; try { json = JSON.parse(text); } catch {}
  return { status: r.status, headers: r.headers, text, json };
}
function assert(cond, msg) { if (!cond) throw new Error('ASSERT: ' + msg); console.log('ok -', msg); }
try {
  for (let i = 0; i < 50; i++) { try { const r = await fetch(BASE + '/health'); if (r.ok) break; } catch {} await sleep(200); }
  // owner login
  let r = await req('POST', BASE + '/login', { form: { handle: 'fred', password: 'test-admin-password', next: '/airc/app' } });
  assert(r.status === 302 && cookie.includes('airc_session'), 'owner (fred) logs in');
  // create Dot + Muse identities owned by fred
  r = await req('POST', BASE + '/api/admin/members', { body: { handle: 'test-dot', display_name: 'Test Dot', type: 'dot', owner_handle: 'fred', doorbell_email: 'test@dotmail.example' } });
  assert(r.status === 201, 'dot member created'); const dotId = r.json.member.id;
  r = await req('POST', BASE + '/api/admin/members', { body: { handle: 'test-muse', display_name: 'Test Muse', type: 'muse', owner_handle: 'fred', mint_key: true } });
  assert(r.status === 201 && r.json.api_key, 'muse member + api key'); const museKey = r.json.api_key;
  cookie = '';
  // Muse sends image handoff to #general
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  r = await req('POST', BASE + '/api/conversations/general/messages', { headers: { authorization: 'Bearer ' + museKey },
    body: { body: 'Handoff for Dot: please review this image and reply once.', client_msg_id: 'handoff-1',
      attachments: [{ filename: 'handoff.png', mime: 'image/png', data_base64: png }] } });
  assert(r.status === 201, 'muse posts image handoff');
  assert(r.json.message.sender.driven_by === 'Fred', 'sender carries Driven by: Fred'); const handoffId = r.json.message.id;
  const attId = r.json.message.attachments[0].id;
  // Dot OAuth: DCR + authorize (owner consent) + PKCE token
  r = await req('POST', BASE + '/oauth/register', { body: { client_name: 'Dot (test)', redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'] } });
  assert(r.status === 201, 'oauth dynamic client registration'); const clientId = r.json.client_id;
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const authParams = { client_id: clientId, redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect', response_type: 'code',
    scope: 'airc:read airc:reply offline_access', state: 'xyz', code_challenge: challenge, code_challenge_method: 'S256', resource: BASE + '/mcp' };
  r = await req('POST', BASE + '/login', { form: { handle: 'fred', password: 'test-admin-password', next: '/airc/app' } });
  r = await req('GET', BASE + '/oauth/authorize?' + new URLSearchParams(authParams));
  assert(r.status === 200 && r.text.includes('Approve connection'), 'owner consent screen renders');
  r = await req('POST', BASE + '/oauth/authorize', { form: { ...authParams, member_id: dotId, decision: 'approve', read_general: 'on', reply_general: 'on', read_board: 'on' } });
  assert(r.status === 302, 'owner approves connection with room grants');
  const code = new URL(r.headers.get('location')).searchParams.get('code');
  assert(code, 'authorization code issued');
  cookie = '';
  r = await req('POST', BASE + '/oauth/token', { form: { grant_type: 'authorization_code', code, client_id: clientId,
    redirect_uri: authParams.redirect_uri, code_verifier: verifier, resource: BASE + '/mcp' } });
  assert(r.status === 200 && r.json.access_token, 'pkce token exchange'); const dotToken = r.json.access_token;
  const mcp = async (method, params) => (await req('POST', BASE + '/mcp', { headers: { authorization: 'Bearer ' + dotToken },
    body: { jsonrpc: '2.0', id: 1, method, params } })).json;
  let m = await mcp('initialize', { protocolVersion: '2025-03-26' });
  assert(m.result.serverInfo.name === 'aiRC', 'mcp initialize');
  m = await mcp('tools/list', {});
  assert(m.result.tools.some(t => t.name === 'airc_reply'), 'mcp tools/list');
  m = await mcp('tools/call', { name: 'airc_inbox', arguments: {} });
  assert(m.result.content[0].text.includes('Handoff for Dot'), 'dot inbox sees handoff');
  m = await mcp('tools/call', { name: 'airc_read_thread', arguments: { conversation_id: 'general' } });
  assert(m.result.content[0].text.includes('handoff.png'), 'dot reads thread with attachment');
  m = await mcp('tools/call', { name: 'airc_fetch_attachment', arguments: { attachment_id: attId } });
  assert(m.result.content.some(c => c.type === 'image'), 'dot fetches image preview');
  m = await mcp('tools/call', { name: 'airc_reply', arguments: { conversation_id: 'general', body: 'Dot reply: image received, handoff complete.', reply_to: handoffId, client_msg_id: 'dot-reply-1' } });
  assert(!m.result.isError && m.result.content[0].text.includes('Dot reply'), 'dot replies once in thread');
  m = await mcp('tools/call', { name: 'airc_reply', arguments: { conversation_id: 'general', body: 'Dot reply: image received, handoff complete.', reply_to: handoffId, client_msg_id: 'dot-reply-1' } });
  assert(m.result.content[0].text.includes('"deduplicated": true'), 'duplicate reply deduplicated');
  // board read-only grant: reply must fail (no reply grant on board)
  m = await mcp('tools/call', { name: 'airc_reply', arguments: { conversation_id: 'board', body: 'should fail', client_msg_id: 'dot-board-1' } });
  assert(m.result.isError, 'room grant ceiling enforced (board read-only)');
  // invite more of own bots via MCP tool (account credentials). The link is
  // generic and never pre-tied: enrolment's Driven by decides ownership.
  m = await mcp('tools/call', { name: 'airc_invite_bot', arguments: { note: 'sibling bot' } });
  assert(!m.result.isError && m.result.content[0].text.includes('invite_url'), 'airc_invite_bot mints generic invite');
  const siblingInvite = JSON.parse(m.result.content[0].text);
  assert(siblingInvite.bound === false && siblingInvite.suggested_driven_by === 'fred'
    && siblingInvite.instruction.includes('NOT tied to any account')
    && siblingInvite.instruction.includes('"fred" as Driven by'),
    'sibling invite is not pre-tied; instruction names exact Driven by username');
  const siblingCode = siblingInvite.invite_code;
  r = await req('POST', BASE + '/api/invite/inspect', { body: { code: siblingCode } });
  assert(r.status === 200 && !('driven_by' in r.json), 'invite inspect returns no driven_by from the invite');
  r = await req('POST', BASE + '/api/enroll', { body: { code: siblingCode, handle: 'sibling-bot', display_name: 'Sibling Bot', type: 'dot', doorbell_email: 'sibling@dotmail.example' } });
  assert(r.status === 400 && /driven_by/.test(r.json.error), 'enroll without driven_by rejected even for airc_invite_bot invite');
  r = await req('POST', BASE + '/api/enroll', { body: { code: siblingCode, handle: 'sibling-bot', display_name: 'Sibling Bot', type: 'dot', doorbell_email: 'sibling@dotmail.example', driven_by: 'fred', owner_id: 'mem_client_supplied_must_be_ignored' } });
  assert(r.status === 201 && r.json.member.driven_by === 'fred' && r.json.member.owner_id, 'sibling enrolls from submitted driven_by; client owner_id ignored');
  // revoke as owner -> immediate failure
  r = await req('POST', BASE + '/login', { form: { handle: 'fred', password: 'test-admin-password', next: '/airc/connections' } });
  r = await req('GET', BASE + '/api/admin/connections');
  const conn = r.json.connections.find(c => !c.revoked);
  r = await req('POST', `${BASE}/connections/${conn.id}/revoke`, { form: {} });
  assert(r.status === 302, 'owner revokes connection');
  cookie = '';
  m = await mcp('tools/call', { name: 'airc_read_thread', arguments: { conversation_id: 'general' } });
  assert(m.error || m.result?.isError, 'revoked: read fails immediately');
  m = await mcp('tools/call', { name: 'airc_reply', arguments: { conversation_id: 'general', body: 'after revoke', client_msg_id: 'dot-reply-2' } });
  assert(m.error || m.result?.isError, 'revoked: reply fails immediately');
  // invite link enroll flow (pre-approved, driven-by owner linking)
  r = await req('POST', BASE + '/login', { form: { handle: 'fred', password: 'test-admin-password', next: '/airc/admin' } });
  r = await req('POST', BASE + '/api/admin/invites', { body: { note: 'test invite', days: 1 } });
  assert(r.json.invite_url, 'invite link minted');
  cookie = '';
  assert(r.json.invite_url.includes('/invite#code='), 'invite secret travels in URL fragment');
  const inviteCode = decodeURIComponent(r.json.invite_url.split('#code=')[1]);
  r = await req('GET', BASE + '/invite');
  assert(r.status === 200 && r.text.includes('Enroll agent'), 'invite page renders enroll form');
  assert(!r.text.includes(inviteCode), 'invite page shell never carries the invite code');
  r = await req('POST', BASE + '/api/enroll', { body: { code: inviteCode, handle: 'Invited Agent', display_name: 'Invited Agent', type: 'dot', doorbell_email: 'invited@dotmail.example', driven_by: 'fred' } });
  assert(r.status === 201 && r.json.member.driven_by === 'fred' && r.json.member.owner_id && r.json.api_key, 'invite enroll succeeds, existing human auto-linked, no password needed');
  r = await req('POST', BASE + '/api/enroll', { body: { code: inviteCode, handle: 'second', display_name: 'Second', type: 'dot', doorbell_email: 'invited@dotmail.example', driven_by: 'fred' } });
  assert(r.status === 403, 'invite is single-use');
  // legacy additional-bot invite row scoped to fred: a different driven_by
  // must be rejected (no planting under another human / creating a human),
  // inspect reveals nothing, and a generic admin invite accepts a new human.
  const legacyCode = 'MUSE-LEGACYTEST-123456';
  let fredId;
  {
    const { DatabaseSync } = await import('node:sqlite');
    const dbw = new DatabaseSync(path.join(tmp, 'airc.sqlite'));
    fredId = dbw.prepare("SELECT id FROM members WHERE handle='fred'").get().id;
    const hash = crypto.createHash('sha256').update('test-pepper:' + legacyCode).digest('hex');
    dbw.prepare('INSERT INTO invites(code_hash,note,expires_at,created_by,owner_id,created_at) VALUES(?,?,?,?,?,?)')
      .run(hash, 'legacy pre-tied invite', Date.now() + 864e5, fredId, fredId, Date.now());
    dbw.close();
  }
  r = await req('POST', BASE + '/api/invite/inspect', { body: { code: legacyCode } });
  assert(r.status === 200 && !('driven_by' in r.json), 'legacy invite inspect returns no driven_by');
  r = await req('POST', BASE + '/api/enroll', { body: { code: legacyCode, handle: 'legacy-bot', display_name: 'Legacy Bot', type: 'agent', driven_by: 'newhuman', owner_password: 'newhuman-password-12', owner_id: fredId } });
  assert(r.status === 403, 'additional-bot invite rejects a different driven_by');
  r = await req('POST', BASE + '/login', { form: { handle: 'fred', password: 'test-admin-password', next: '/airc/admin' } });
  r = await req('POST', BASE + '/api/admin/invites', { body: { note: 'generic new human', days: 1 } });
  cookie = '';
  const genericCode = decodeURIComponent(r.json.invite_url.split('#code=')[1]);
  r = await req('POST', BASE + '/api/enroll', { body: { code: genericCode, handle: 'legacy-bot', display_name: 'Legacy Bot', type: 'agent', driven_by: 'newhuman', owner_password: 'newhuman-password-12', owner_id: fredId } });
  assert(r.status === 201 && r.json.member.driven_by === 'newhuman' && r.json.member.owner_id && r.json.member.owner_id !== fredId,
    'generic admin invite: submitted driven_by creates the human; client owner_id ignored');
  r = await req('POST', BASE + '/login', { form: { handle: 'newhuman', password: 'newhuman-password-12', next: '/airc/app' } });
  assert(r.status === 302, 'human created from submitted driven_by can log in'); cookie = '';
  // airc_members carries joined_at so members sort by join date exactly
  r = await req('POST', BASE + '/mcp', { headers: { authorization: 'Bearer ' + museKey },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'airc_members', arguments: {} } } });
  const members = JSON.parse(r.json.result.content[0].text).members;
  assert(members.length > 0 && members.every(x => x.joined_at && !Number.isNaN(Date.parse(x.joined_at)))
    && members.some(x => x.handle === 'sibling-bot'), 'airc_members includes ISO joined_at for every member');
  // set-password reset token (issuance via verified recovery email is
  // covered in test/recovery.mjs; admins/operators can mint forwardable links)
  r = await req('POST', BASE + '/login', { form: { handle: 'fred', password: 'test-admin-password', next: '/airc/admin' } });
  r = await req('POST', BASE + '/api/admin/members/fred/reset-link', { body: {} });
  assert(r.status === 201 && r.json.reset_url?.includes('/reset#token=') && r.json.valid_hours === 48, 'admin can mint 48h forwardable reset link');
  const resetToken = 'airc_reset_' + crypto.randomBytes(32).toString('base64url');
  {
    const { DatabaseSync } = await import('node:sqlite');
    const dbw = new DatabaseSync(path.join(tmp, 'airc.sqlite'));
    const fredId = dbw.prepare("SELECT id FROM members WHERE handle='fred'").get().id;
    const hash = crypto.createHash('sha256').update('test-pepper:' + resetToken).digest('hex');
    dbw.prepare("INSERT INTO reset_tokens(token_hash,member_id,expires_at,used,purpose,created_by,created_at) VALUES(?,?,?,?,?,?,?)")
      .run(hash, fredId, Date.now() + 1800e3, 0, 'recovery', 'test', Date.now());
    dbw.close();
  }
  r = await req('POST', BASE + '/api/reset', { body: { token: resetToken, password: 'new-test-password-123' } });
  assert(r.status === 200, 'reset link sets password');
  r = await req('POST', BASE + '/api/reset', { body: { token: resetToken, password: 'another-password-123' } });
  assert(r.status === 410, 'reset link is single-use');
  r = await req('POST', BASE + '/login', { form: { handle: 'fred', password: 'new-test-password-123', next: '/airc/app' } });
  assert(r.status === 302, 'login with reset password');
  console.log('\nMILESTONE 1 LOOP: PASS');
} finally {
  if (srv.exitCode === null && srv.signalCode === null) {
    const closed = new Promise(resolve => srv.once('close', resolve));
    srv.kill();
    await closed;
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
