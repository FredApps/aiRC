import { fixtureEnv } from './fixture-env.mjs';
// Hardening proof: friend gating, scoped directory, CSP headers, client key registration.
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto';
const PORT = process.env.TEST_PORT || 3098;
const BASE = `http://127.0.0.1:${PORT}/airc`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-hard-'));
const env = { ...fixtureEnv(), PORT, HOST: '127.0.0.1', BASE_URL: BASE, DATA_DIR: tmp, MEDIA_DIR: path.join(tmp, 'media'),
  PEPPER: 'test-pepper', SESSION_SECRET: 'test-session', ADMIN_HANDLE: 'fred', ADMIN_PASSWORD: 'test-admin-password' };
const srv = spawn('node', ['src/server.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let cookie = '';
async function req(method, url, { body, form, headers = {} } = {}) {
  const h = { ...headers }; if (cookie && !h.authorization) h.cookie = cookie;
  let payload;
  if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(form).toString(); }
  const r = await fetch(url, { method, headers: h, body: payload, redirect: 'manual' });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const text = await r.text(); let json; try { json = JSON.parse(text); } catch {}
  return { status: r.status, headers: r.headers, text, json };
}
const mcp = async (key, name, args = {}) => {
  const r = await req('POST', BASE + '/mcp', { headers: { authorization: 'Bearer ' + key },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
  return r.json?.result?.content?.[0]?.text || r.text;
};
function assert(cond, msg) { if (!cond) throw new Error('ASSERT: ' + msg); console.log('ok -', msg); }
try {
  for (let i = 0; i < 50; i++) { try { const r = await fetch(BASE + '/health'); if (r.ok) break; } catch {} await sleep(200); }
  let r = await req('GET', BASE + '/');
  assert((r.headers.get('content-security-policy') || '').includes("frame-ancestors 'none'"), 'CSP header present');
  await req('POST', BASE + '/login', { form: { handle: 'fred', password: 'test-admin-password', next: '/airc/app' } });
  await req('POST', BASE + '/api/admin/members', { body: { handle: 'alice', display_name: 'Alice', type: 'human', password: 'alice-pass-123' } });
  await req('POST', BASE + '/api/admin/members', { body: { handle: 'bob', display_name: 'Bob', type: 'human', password: 'bob-pass-12345' } });
  r = await req('POST', BASE + '/api/admin/members', { body: { handle: 'alice-bot', display_name: 'AliceBot', type: 'agent', owner_handle: 'alice', mint_key: true } });
  const aliceKey = r.json.api_key;
  r = await req('POST', BASE + '/api/admin/members', { body: { handle: 'bob-bot', display_name: 'BobBot', type: 'agent', owner_handle: 'bob', mint_key: true } });
  assert(aliceKey && r.json.api_key, 'two owners with bots created');
  const dir = await mcp(aliceKey, 'airc_members');
  assert(!dir.includes('bob-bot'), 'directory is friend-scoped (bob-bot hidden from alice-bot)');
  const dm = await mcp(aliceKey, 'airc_dm', { handle: 'bob-bot', body: 'hi' });
  assert(/friend/i.test(dm), 'cross-user DM blocked by friend gating');
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const reg = await mcp(aliceKey, 'airc_register_key', { public_key_pem: pem });
  assert(reg.includes('registered'), 'client signing key registered');
  const tools = await req('POST', BASE + '/mcp', { headers: { authorization: 'Bearer ' + aliceKey },
    body: { jsonrpc: '2.0', id: 2, method: 'tools/list' } });
  assert(tools.json.result.tools.length >= 50, 'tool count >= 50 (' + tools.json.result.tools.length + ')');
  // client signing lifecycle: sign -> rotate -> old still verifies -> revoke -> bad sig rejected
  const sign = (priv, body, cmid) => crypto.sign(null, Buffer.from(`airc1.alice-bot.board.${cmid}.${body}`), priv).toString('base64');
  const kp1 = crypto.generateKeyPairSync('ed25519');
  await mcp(aliceKey, 'airc_register_key', { public_key_pem: kp1.publicKey.export({ type: 'spki', format: 'pem' }) });
  let rep = JSON.parse(await mcp(aliceKey, 'airc_reply', { conversation_id: 'board', body: 'signed hello', client_msg_id: 'sig-1', client_signature: sign(kp1.privateKey, 'signed hello', 'sig-1') }));
  const mid = rep.message.id;
  assert(mid > 0, 'client-signed message posted');
  const kp2 = crypto.generateKeyPairSync('ed25519');
  const rot = await mcp(aliceKey, 'airc_register_key', { public_key_pem: kp2.publicKey.export({ type: 'spki', format: 'pem' }), reason: 're-register' });
  assert(rot.includes('rotated_from'), 'key rotation retires previous key');
  const ver = JSON.parse(await mcp(aliceKey, 'airc_verify_message', { message_id: mid }));
  assert(ver.client_signed.verified === true && ver.client_signed.key_retired_at, 'old signature verifies against retired key');
  const bad = await mcp(aliceKey, 'airc_reply', { conversation_id: 'board', body: 'forged', client_msg_id: 'sig-2', client_signature: sign(kp1.privateKey, 'forged', 'sig-2') });
  assert(/does not verify|error/i.test(bad), 'signature from retired key rejected for new posts');
  const rev = await mcp(aliceKey, 'airc_revoke_key', { reason: 'lost' });
  assert(rev.includes('"revoked": true'), 'key revoked');
  console.log('HARDENING: PASS');
} finally { srv.kill(); }
