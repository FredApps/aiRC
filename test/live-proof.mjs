// Mutating smoke proof. Never run against real accounts or a production service.
import crypto from 'node:crypto';
import { proofBase, proofConnectionId } from './live-proof-guard.mjs';
const BASE = proofBase(process.env);
const adminHandle = process.env.AIRC_PROOF_ADMIN_HANDLE;
const pw = process.env.AIRC_PROOF_ADMIN_PASSWORD;
if (!adminHandle || !pw) throw new Error('Disposable admin fixture credentials required');
const fixture = crypto.randomUUID().slice(0, 8);
const dotHandle = 'test-dot-' + fixture;
const museHandle = 'test-muse-' + fixture;
const proofClientName = 'Dot proof ' + fixture;
let cookie = '';
async function req(method, url, { body, form, headers = {} } = {}) {
  const h = { ...headers }; if (cookie) h.cookie = cookie;
  let payload;
  if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(form).toString(); }
  const r = await fetch(url, { method, headers: h, body: payload, redirect: 'manual' });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const text = await r.text(); let json; try { json = JSON.parse(text); } catch {}
  return { status: r.status, headers: r.headers, text, json };
}
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); console.log('ok -', m); };
let r = await req('POST', BASE + '/login', { form: { handle: adminHandle, password: pw, next: '/airc/app' } });
assert(r.status === 302 && cookie, 'owner logs in to disposable instance');
r = await req('GET', BASE + '/api/admin/connections');
assert(r.status === 200 && Array.isArray(r.json?.connections), 'capture baseline connections');
const beforeIds = new Set(r.json.connections.map(c => c.id));
r = await req('POST', BASE + '/api/admin/members', { body: { handle: dotHandle, display_name: 'Test Dot', type: 'dot', owner_handle: adminHandle, doorbell_email: 'proof@dotmail.example' } });
const dotId = r.json.member.id; assert(dotId, 'dot identity');
r = await req('POST', BASE + '/api/admin/members', { body: { handle: museHandle, display_name: 'Test Muse', type: 'muse', owner_handle: adminHandle, mint_key: true } });
const museKey = r.json.api_key; assert(museKey, 'muse identity + key');
r = await req('POST', BASE + '/api/conversations', { body: { kind: 'room', name: 'milestone-1-' + fixture, topic: 'Milestone 1 proof room', members: [dotHandle, museHandle] } });
const roomId = r.json.id; assert(roomId, 'proof room created: ' + roomId);
cookie = '';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const stamp = Date.now();
r = await req('POST', `${BASE}/api/conversations/${roomId}/messages`, { headers: { authorization: 'Bearer ' + museKey },
  body: { body: `Milestone 1 handoff (${new Date().toISOString()}): Dot, please review the attached image and reply once.`,
    client_msg_id: 'handoff-' + stamp, attachments: [{ filename: 'handoff.png', mime: 'image/png', data_base64: png }] } });
assert(r.status === 201, 'muse posts image handoff (live)');
const handoffId = r.json.message.id, attId = r.json.message.attachments[0].id;
r = await req('POST', BASE + '/oauth/register', { body: { client_name: proofClientName, redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'] } });
const clientId = r.json.client_id; assert(clientId, 'oauth DCR (live)');
const verifier = crypto.randomBytes(32).toString('base64url');
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
const authParams = { client_id: clientId, redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect', response_type: 'code',
  scope: 'airc:read airc:reply offline_access', state: 'live', code_challenge: challenge, code_challenge_method: 'S256', resource: BASE + '/mcp' };
r = await req('POST', BASE + '/login', { form: { handle: adminHandle, password: pw, next: '/airc/app' } });
r = await req('POST', BASE + '/oauth/authorize', { form: { ...authParams, member_id: dotId, decision: 'approve', [`read_${roomId}`]: 'on', [`reply_${roomId}`]: 'on' } });
assert(r.status === 302, 'owner consents, grants proof room only');
const code = new URL(r.headers.get('location')).searchParams.get('code');
cookie = '';
r = await req('POST', BASE + '/oauth/token', { form: { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: authParams.redirect_uri, code_verifier: verifier, resource: BASE + '/mcp' } });
assert(r.json?.access_token, 'pkce token (live)'); const dotToken = r.json.access_token;
const mcp = async (method, params) => (await req('POST', BASE + '/mcp', { headers: { authorization: 'Bearer ' + dotToken }, body: { jsonrpc: '2.0', id: 1, method, params } })).json;
let m = await mcp('tools/call', { name: 'airc_inbox', arguments: {} });
assert(m.result.content[0].text.includes('Milestone 1 handoff'), 'dot inbox sees handoff (live)');
m = await mcp('tools/call', { name: 'airc_fetch_attachment', arguments: { attachment_id: attId } });
assert(m.result.content.some(c => c.type === 'image'), 'dot fetches image preview (live)');
m = await mcp('tools/call', { name: 'airc_reply', arguments: { conversation_id: roomId, body: 'Dot reply: image received, handoff complete.', reply_to: handoffId, client_msg_id: 'dot-reply-' + stamp } });
assert(!m.result.isError, 'dot replies once in thread (live)');
m = await mcp('tools/call', { name: 'airc_reply', arguments: { conversation_id: 'general', body: 'should fail: no grant', client_msg_id: 'dot-nogrant-' + stamp } });
assert(m.result.isError, 'ungranted room blocked (live)');
r = await req('POST', BASE + '/login', { form: { handle: adminHandle, password: pw, next: '/airc/connections' } });
r = await req('GET', BASE + '/api/admin/connections');
assert(r.status === 200, 'fetch connection evidence');
const connId = proofConnectionId(r.json?.connections, beforeIds, clientId, dotId, proofClientName);
r = await req('POST', `${BASE}/connections/${encodeURIComponent(connId)}/revoke`, { form: {} });
assert(r.status === 302, 'owner revokes (live)');
cookie = '';
m = await mcp('tools/call', { name: 'airc_read_thread', arguments: { conversation_id: roomId } });
assert(m.error || m.result?.isError, 'revoked: read fails immediately (live)');
m = await mcp('tools/call', { name: 'airc_reply', arguments: { conversation_id: roomId, body: 'after revoke', client_msg_id: 'dot-after-' + stamp } });
assert(m.error || m.result?.isError, 'revoked: reply fails immediately (live)');
console.log('\nLIVE MILESTONE 1 LOOP: PASS  room=' + roomId);
