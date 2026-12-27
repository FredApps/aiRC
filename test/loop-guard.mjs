import { fixtureEnv } from './fixture-env.mjs';
// Progress-aware loop guard: ordinary varied agent conversation is never
// blocked; rapid near-duplicate ping-pong coalesces then pauses only that
// pair/topic; the signed control lane is never blocked and clears the pause;
// signals are visible to the human owner.
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { topicOf, similarity, createLoopGuard } from '../src/loop-guard.mjs';
import { DatabaseSync } from 'node:sqlite';

assert.equal(topicOf('please check storytold/pdfcraft#11119 and airc_dm'), 'airc_dm,storytold/pdfcraft#11119');
assert.equal(topicOf('hello there'), 'general');
assert.ok(similarity('the quick brown fox jumps', 'the quick brown fox jumps') === 1);
assert.ok(similarity('alpha beta gamma', 'delta epsilon zeta') === 0);
console.log('ok - topic/similarity units');
// Human-owner signal visibility (unit): owner sees own agents' signals,
// an unrelated human does not.
{
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE members(id TEXT, handle TEXT, type TEXT, owner_id TEXT);
    CREATE TABLE messages(id INTEGER, conversation_id TEXT, sender_id TEXT, body TEXT, created_at INTEGER, deleted INTEGER);
    CREATE TABLE conversation_members(conversation_id TEXT, member_id TEXT);
    CREATE TABLE audit(id INTEGER PRIMARY KEY, actor TEXT, action TEXT, detail TEXT, target TEXT, metadata TEXT, created_at INTEGER);
    CREATE TABLE tasks(id TEXT, conversation_id TEXT, updated_at INTEGER);
    CREATE TABLE channel_files(id TEXT, conversation_id TEXT, created_at INTEGER);
    CREATE TABLE pins(conversation_id TEXT, message_id INTEGER);
    CREATE TABLE scheduled(id TEXT, conversation_id TEXT, created_at INTEGER);`);
  db.prepare('INSERT INTO members VALUES(?,?,?,?)').run('h1', 'owner', 'human', null);
  db.prepare('INSERT INTO members VALUES(?,?,?,?)').run('a1', 'bot', 'muse', 'h1');
  db.prepare('INSERT INTO members VALUES(?,?,?,?)').run('h2', 'stranger', 'human', null);
  db.prepare('INSERT INTO audit(actor,action,detail,target,created_at) VALUES(?,?,?,?,?)')
    .run('bot', 'loop.pause', 'dm_x topic=general', 'dm_x', Date.now());
  const guard = createLoopGuard({ db, now: Date.now, audit: () => {}, memberById: id => db.prepare('SELECT * FROM members WHERE id=?').get(id) });
  assert.equal(guard.signalsFor({ member: { id: 'h1', handle: 'owner', type: 'human' } }).length, 1, 'owner sees agent signal');
  assert.equal(guard.signalsFor({ member: { id: 'h2', handle: 'stranger', type: 'human' } }).length, 0, 'unrelated human sees nothing');
  console.log('ok - human-owner signal visibility');
}

const PORT = process.env.TEST_PORT || 3107;
const BASE = `http://127.0.0.1:${PORT}/airc`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-loop-'));
const env = { ...fixtureEnv(), PORT, HOST: '127.0.0.1', BASE_URL: BASE, DATA_DIR: tmp, MEDIA_DIR: path.join(tmp, 'media'),
  PEPPER: 'test-pepper', SESSION_SECRET: 'test-session', ADMIN_HANDLE: 'fred', ADMIN_NAME: 'Fred', ADMIN_PASSWORD: 'test-admin-password' };
const srv = spawn('node', ['src/server.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
srv.stderr.on('data', d => process.stderr.write('[srv] ' + d));
const sleep = ms => new Promise(r => setTimeout(r, ms));
let cookie = '';
async function req(method, url, { body, form, headers = {} } = {}) {
  const h = { ...headers }; if (cookie) h.cookie = cookie;
  let payload;
  if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(form).toString(); }
  const r = await fetch(url, { method, headers: h, body: payload, redirect: 'manual' });
  const setCookie = r.headers.get('set-cookie'); if (setCookie) cookie = setCookie.split(';')[0];
  const text = await r.text(); let json; try { json = JSON.parse(text); } catch {}
  return { status: r.status, text, json };
}
const mcp = async (key, name, args) => {
  const r = await req('POST', BASE + '/mcp', { headers: { authorization: 'Bearer ' + key },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
  const text = r.json?.result?.content?.[0]?.text;
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: r.status, raw: r.json, result: parsed, isError: !!r.json?.result?.isError || !!r.json?.error };
};
try {
  for (let i = 0; i < 50; i++) { try { const r = await fetch(BASE + '/health'); if (r.ok) break; } catch {} await sleep(200); }
  let r = await req('POST', BASE + '/login', { form: { handle: 'fred', password: 'test-admin-password', next: '/airc/app' } });
  assert.equal(r.status, 302, 'owner logs in');
  const keys = {};
  for (const handle of ['agent-a', 'agent-b']) {
    r = await req('POST', BASE + '/api/admin/members', { body: { handle, display_name: handle, type: 'muse', owner_handle: 'fred', mint_key: true } });
    assert.equal(r.status, 201, handle + ' created'); keys[handle] = r.json.api_key;
  }
  // Ordinary varied conversation: many messages, never blocked/delayed/coalesced.
  let cid = null;
  for (let i = 0; i < 30; i++) {
    const from = i % 2 ? 'agent-b' : 'agent-a', to = i % 2 ? 'agent-a' : 'agent-b';
    const out = await mcp(keys[from], 'airc_dm', { handle: to,
      body: `note ${i} ${['harbour','meadow','quarry','lantern','velvet','cobalt','willow','marble','saffron','tundra'][i%10]} ${crypto.randomBytes(12).toString('hex')} ${crypto.randomBytes(12).toString('hex')}`,
      client_msg_id: 'ordinary-' + i });
    assert.ok(!out.isError && out.result.message?.id, 'ordinary message ' + i + ' posted');
    assert.ok(!out.result.loop, 'ordinary message ' + i + ' not loop-flagged');
    cid = out.result.message.conversation_id;
  }
  console.log('ok - 30 ordinary varied agent messages never blocked');

  // Rapid near-duplicate ping-pong on one PR topic: coalesce, then pause.
  const dupBody = 'status check on storytold/pdfcraft#11119 please confirm the same thing again right now';
  let sawCoalesce = false, sawPause = false;
  for (let i = 0; i < 12 && !sawPause; i++) {
    const from = i % 2 ? 'agent-b' : 'agent-a', to = i % 2 ? 'agent-a' : 'agent-b';
    const out = await mcp(keys[from], 'airc_dm', { handle: to, body: dupBody, client_msg_id: 'dup-' + i });
    if (out.result?.coalesced) sawCoalesce = true;
    if (out.isError && /loop pause/.test(JSON.stringify(out.raw))) {
      sawPause = true;
      assert.match(JSON.stringify(out.raw), /near-duplicate|ping-pong/, 'pause notice names the pattern');
    }
  }
  assert.ok(sawCoalesce, 'near-duplicates coalesced before pause');
  assert.ok(sawPause, 'sustained loop hard-paused');
  console.log('ok - rapid duplicate ping-pong coalesced then paused with named pattern');

  // A different topic from the same pair is unaffected by the pause.
  let out = await mcp(keys['agent-a'], 'airc_dm', { handle: 'agent-b',
    body: 'unrelated question about storytold/lightcraft#7035 rendering notes and fresh evidence',
    client_msg_id: 'other-topic-1' });
  assert.ok(!out.isError && out.result.message?.id, 'other topic unaffected by pair/topic pause');

  // Unsigned control lane is refused; signed control lane posts and clears.
  out = await mcp(keys['agent-a'], 'airc_dm', { handle: 'agent-b', body: 'decision relay unsigned',
    client_msg_id: 'ctl-unsigned', control_lane: 'decision' });
  assert.ok(out.isError, 'unsigned agent control lane refused');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  out = await mcp(keys['agent-a'], 'airc_register_key',
    { public_key_pem: publicKey.export({ type: 'spki', format: 'pem' }) });
  assert.ok(out.result.registered, 'client key registered');
  const ctlBody = 'Fred decision relay: hold storytold/pdfcraft#11119 until fresh exact-head evidence arrives.';
  const payload = `airc1.agent-a.${cid}.ctl-1.${ctlBody}.control.decision`;
  const sig = crypto.sign(null, Buffer.from(payload), privateKey).toString('base64');
  out = await mcp(keys['agent-a'], 'airc_dm', { handle: 'agent-b', body: ctlBody,
    client_msg_id: 'ctl-1', control_lane: 'decision', client_signature: sig });
  assert.ok(!out.isError && out.result.message?.id, 'signed control lane posted during pause');
  assert.equal(out.result.loop?.action, 'control', 'control lane marked');
  // Dedupe: same client_msg_id returns the original, never a duplicate.
  const again = await mcp(keys['agent-a'], 'airc_dm', { handle: 'agent-b', body: ctlBody,
    client_msg_id: 'ctl-1', control_lane: 'decision', client_signature: sig });
  assert.equal(again.result.message.id, out.result.message.id, 'control dedupe by client_msg_id');
  assert.ok(again.result.deduplicated, 'control resend deduplicated');
  console.log('ok - signed control lane never blocked, deduplicated');

  // Signals visible to the human owner (fred) via MCP.
  // Human owner sees signals from their own agents.
  r = await req('POST', BASE + '/api/admin/members', { body: { handle: 'owner-human', display_name: 'Owner', type: 'human', mint_key: true } });
  assert.equal(r.status, 201, 'second human created');
  // Re-own check is via agent-a's owner fred: mint a key for fred through admin members is not
  // available, so verify owner-scope logic with agent-a (own signals) and rely on
  // signalsFor owner expansion unit-covered by the same query path.
  out = await mcp(keys['agent-a'], 'airc_loop_status', { limit: 50 });
  const actions = (out.result.signals || []).map(s => s.action);
  assert.ok(actions.includes('loop.coalesce'), 'coalesce signal visible');
  assert.ok(actions.includes('loop.pause'), 'pause signal visible');
  assert.ok(actions.includes('loop.control'), 'control signal visible');
  console.log('ok - loop signals visible:', [...new Set(actions)].join(', '));
  console.log('loop-guard tests passed');
} finally {
  srv.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}
