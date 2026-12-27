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
  // Control reservations queue sequentially and boundedly: burst beyond the
  // 10-token capacity waits 6s, 12s, 18s... (never one shared slot), capped.
  const delays = Array.from({ length: 20 }, () => guard.controlDelay('a1'));
  assert.deepEqual(delays.slice(0, 10), Array(10).fill(0), 'control burst capacity immediate');
  [6000, 12000, 18000, 24000, 30000].forEach((want, i) =>
    assert.ok(Math.abs(delays[10 + i] - want) <= 50, `excess control reservation ${i} queues ~${want}ms, got ${delays[10 + i]}`));
  assert.ok(delays.slice(15).every(d => d <= 30000 && d >= 29950), 'control delay bounded at 30s even for urgent excess');
  console.log('ok - control reservation queue sequential and bounded');
}

const PORT = process.env.TEST_PORT || 3107;
const BASE = `http://127.0.0.1:${PORT}/airc`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-loop-'));
const env = { ...fixtureEnv(), PORT, HOST: '127.0.0.1', BASE_URL: BASE, DATA_DIR: tmp, MEDIA_DIR: path.join(tmp, 'media'),
  PEPPER: 'test-pepper', AIRC_STAGE_DELAY_MS: '3000', SESSION_SECRET: 'test-session', ADMIN_HANDLE: 'fred', ADMIN_NAME: 'Fred', ADMIN_PASSWORD: 'test-admin-password' };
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
    r = await req('POST', BASE + '/api/admin/members', { body: { handle, display_name: handle, type: 'muse', owner_handle: 'fred', mint_key: true, ...(handle === 'agent-a' ? { role: 'operator' } : {}) } });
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
  const payload = 'airc2.control.decision\n' + JSON.stringify(['agent-a', cid, 'ctl-1', ctlBody]);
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
  // Persisted signed-control metadata: recipients can identify lane/domain.
  assert.deepEqual(out.result.message.control,
    { lane: 'decision', domain: 'airc2.control.decision', verified: true }, 'control metadata in message view');
  out = await mcp(keys['agent-b'], 'airc_inbox', { since: 0, limit: 200 });
  const ctlSeen = (out.result.messages || []).find(m => m.control?.lane === 'decision');
  assert.ok(ctlSeen && ctlSeen.control.domain === 'airc2.control.decision' && ctlSeen.control.verified,
    'recipient inbox view carries persisted control metadata');
  out = await mcp(keys['agent-b'], 'airc_verify_message', { message_id: ctlSeen.id });
  assert.equal(out.result.control?.lane, 'decision', 'verify_message reports control lane');
  assert.equal(out.result.control?.domain, 'airc2.control.decision', 'verify_message reports control domain');
  assert.ok(out.result.client_signed?.verified, 'verify_message verifies control-domain client signature');
  console.log('ok - signed control metadata persisted and verifiable by recipient');
  // Negative cross-domain: signatures over the ordinary legacy payload, the
  // old delimiter control payload, or a different lane must not admit a
  // control message; delimiter-laden bodies cannot collide across fields.
  for (const [label, negId, badPayload] of [
    ['ordinary legacy', 'ctl-neg-ordinary', `airc1.agent-a.${cid}.ctl-neg-ordinary.${ctlBody}`],
    ['old delimiter control', 'ctl-neg-old', `airc1.agent-a.${cid}.ctl-neg-old.${ctlBody}.control.decision`],
    ['wrong lane', 'ctl-neg-lane', 'airc2.control.hold\n' + JSON.stringify(['agent-a', cid, 'ctl-neg-lane', ctlBody])],
    ['shifted fields', 'ctl-neg-shift', 'airc2.control.decision\n' + JSON.stringify(['agent-a', cid, 'ctl-neg-shift', ctlBody + '.control.decision'])],
  ]) {
    const badSig = crypto.sign(null, Buffer.from(badPayload), privateKey).toString('base64');
    out = await mcp(keys['agent-a'], 'airc_dm', { handle: 'agent-b', body: ctlBody,
      client_msg_id: negId, control_lane: 'decision', client_signature: badSig });
    assert.ok(out.isError, label + ' signature refused for control lane (same id/body)');
    // Positive control: identical id and body with the canonical payload posts.
    const goodSig = crypto.sign(null, Buffer.from('airc2.control.decision\n' + JSON.stringify(['agent-a', cid, negId, ctlBody])), privateKey).toString('base64');
    out = await mcp(keys['agent-a'], 'airc_dm', { handle: 'agent-b', body: ctlBody,
      client_msg_id: negId, control_lane: 'decision', client_signature: goodSig });
    assert.ok(!out.isError && out.result.message?.id, label + ' positive control same id/body posts');
  }
  console.log('ok - cross-domain/legacy/wrong-lane signatures refused for control lane');
  // Failed attachment staging must not clear a pause or audit a control
  // message that never posted: recreate the pause, send a signed control
  // with an invalid attachment, and confirm the pause survives; a valid
  // signed control then clears it.
  let pausedAgain = false;
  for (let i = 0; i < 16 && !pausedAgain; i++) {
    const from = i % 2 ? 'agent-b' : 'agent-a', to = i % 2 ? 'agent-a' : 'agent-b';
    out = await mcp(keys[from], 'airc_dm', { handle: to, body: dupBody, client_msg_id: 'dup2-' + i });
    if (out.isError && /loop pause/.test(JSON.stringify(out.raw))) pausedAgain = true;
  }
  assert.ok(pausedAgain, 'pause recreated for failed-staging regression');
  const failBody = 'signed hold with a broken attachment must not clear the pause';
  const failSig = crypto.sign(null, Buffer.from('airc2.control.hold\n' + JSON.stringify(['agent-a', cid, 'ctl-fail-stage', failBody])), privateKey).toString('base64');
  out = await mcp(keys['agent-a'], 'airc_dm', { handle: 'agent-b', body: failBody,
    client_msg_id: 'ctl-fail-stage', control_lane: 'hold', client_signature: failSig,
    attachments: [{ filename: 'empty.bin', mime: 'application/octet-stream', data_base64: '' }] });
  assert.ok(out.isError, 'operator control with invalid attachment refused at staging: ' + JSON.stringify(out.raw).slice(0, 200));
  out = await mcp(keys['agent-a'], 'airc_dm', { handle: 'agent-b', body: dupBody, client_msg_id: 'dup2-after-fail' });
  assert.ok(out.isError && /loop pause/.test(JSON.stringify(out.raw)), 'pause survives failed control staging');
  const okBody = 'signed hold that actually posts and clears the pause';
  const okSig = crypto.sign(null, Buffer.from('airc2.control.hold\n' + JSON.stringify(['agent-a', cid, 'ctl-ok-clear', okBody])), privateKey).toString('base64');
  out = await mcp(keys['agent-a'], 'airc_dm', { handle: 'agent-b', body: okBody,
    client_msg_id: 'ctl-ok-clear', control_lane: 'hold', client_signature: okSig });
  assert.ok(!out.isError && out.result.message?.id, 'valid operator signed control posts after failed staging');
  out = await mcp(keys['agent-a'], 'airc_dm', { handle: 'agent-b', body: 'fresh unrelated words after operator clear zqxjkvb wobble', client_msg_id: 'after-clear-1' });
  assert.ok(!out.isError && out.result.message?.id, 'ordinary message flows after posted operator control clears pause');
  console.log('ok - failed control staging does not clear pause; posted control does');
  // Demotion during control delay: clear privilege derives from the final
  // role at commit. Exhaust agent-a's control bucket, recreate the pause,
  // start a delayed signed control, demote agent-a to member mid-delay; the
  // message may post but the pause must remain.
  for (let i = 0; i < 3; i++) {
    const b = 'bucket filler control ' + i;
    const sg = crypto.sign(null, Buffer.from('airc2.control.decision\n' + JSON.stringify(['agent-a', cid, 'ctl-fill-' + i, b])), privateKey).toString('base64');
    out = await mcp(keys['agent-a'], 'airc_dm', { handle: 'agent-b', body: b, client_msg_id: 'ctl-fill-' + i, control_lane: 'decision', client_signature: sg });
    assert.ok(!out.isError, 'bucket filler control ' + i + ' posted');
  }
  let pausedThird = false;
  for (let i = 0; i < 16 && !pausedThird; i++) {
    const from = i % 2 ? 'agent-b' : 'agent-a', to = i % 2 ? 'agent-a' : 'agent-b';
    out = await mcp(keys[from], 'airc_dm', { handle: to, body: dupBody, client_msg_id: 'dup3-' + i });
    if (out.isError && /loop pause/.test(JSON.stringify(out.raw))) pausedThird = true;
  }
  assert.ok(pausedThird, 'pause recreated for demotion regression');
  const demBody = 'delayed operator control demoted before commit';
  const demSig = crypto.sign(null, Buffer.from('airc2.control.hold\n' + JSON.stringify(['agent-a', cid, 'ctl-demoted', demBody])), privateKey).toString('base64');
  const delayedCtl = mcp(keys['agent-a'], 'airc_dm', { handle: 'agent-b', body: demBody,
    client_msg_id: 'ctl-demoted', control_lane: 'hold', client_signature: demSig });
  await sleep(500);
  r = await req('POST', BASE + '/api/admin/members/agent-a/role', { body: { role: 'member' } });
  assert.equal(r.status, 200, 'agent-a demoted during control delay');
  out = await delayedCtl;
  assert.ok(!out.isError && out.result.message?.id, 'demoted member control message still posts');
  out = await mcp(keys['agent-a'], 'airc_dm', { handle: 'agent-b', body: dupBody, client_msg_id: 'dup3-after-demote' });
  assert.ok(out.isError && /loop pause/.test(JSON.stringify(out.raw)), 'pause remains after demoted control commit');
  r = await req('POST', BASE + '/api/admin/members/agent-a/role', { body: { role: 'operator' } });
  assert.equal(r.status, 200, 'agent-a restored to operator');
  console.log('ok - demotion during delay: message posts, pause remains');
  // Demotion during attachment STAGING (after initial role check, before
  // final publish): pause must remain. Agent-a bucket is empty, so this
  // control first waits ~6s reserved delay, then stages for 3s (test hook);
  // demote at ~7s, inside staging.
  const stageBody = 'operator control demoted during attachment staging';
  const stageSig = crypto.sign(null, Buffer.from('airc2.control.hold\n' + JSON.stringify(['agent-a', cid, 'ctl-demoted-staging', stageBody])), privateKey).toString('base64');
  const stagingCtl = mcp(keys['agent-a'], 'airc_dm', { handle: 'agent-b', body: stageBody,
    client_msg_id: 'ctl-demoted-staging', control_lane: 'hold', client_signature: stageSig,
    attachments: [{ filename: 'note.txt', mime: 'text/plain', data_base64: Buffer.from('staging note').toString('base64') }] });
  await sleep(7000);
  r = await req('POST', BASE + '/api/admin/members/agent-a/role', { body: { role: 'member' } });
  assert.equal(r.status, 200, 'agent-a demoted during attachment staging');
  out = await stagingCtl;
  assert.ok(!out.isError && out.result.message?.id, 'staging-demoted control message still posts');
  assert.equal(out.result.message.attachments?.length, 1, 'staging-demoted control attachment posted');
  out = await mcp(keys['agent-a'], 'airc_dm', { handle: 'agent-b', body: dupBody, client_msg_id: 'dup3-after-staging-demote' });
  assert.ok(out.isError && /loop pause/.test(JSON.stringify(out.raw)), 'pause remains after staging demotion');
  r = await req('POST', BASE + '/api/admin/members/agent-a/role', { body: { role: 'operator' } });
  assert.equal(r.status, 200, 'agent-a restored to operator after staging demotion');
  console.log('ok - demotion during attachment staging: message posts, pause remains');

  // Ordinary-lane saturation cannot starve signed control: saturate a fresh
  // sender's 300/min ordinary limit with varied unique-topic messages, then
  // burst ordinary attempts concurrently with all four signed control lanes.
  r = await req('POST', BASE + '/api/admin/members', { body: { handle: 'agent-c', display_name: 'agent-c', type: 'muse', owner_handle: 'fred', mint_key: true } });
  assert.equal(r.status, 201, 'agent-c created'); keys['agent-c'] = r.json.api_key;
  const cKeys = crypto.generateKeyPairSync('ed25519');
  out = await mcp(keys['agent-c'], 'airc_register_key',
    { public_key_pem: cKeys.publicKey.export({ type: 'spki', format: 'pem' }) });
  assert.ok(out.result.registered, 'agent-c key registered');
  let cCid = null;
  for (let base = 0; base < 300; base += 50) {
    const batch = await Promise.all(Array.from({ length: 50 }, (_, j) => {
      const i = base + j;
      return mcp(keys['agent-c'], 'airc_dm', { handle: 'agent-b',
        body: `saturation note repo${i}#${1000 + i} ${crypto.randomBytes(16).toString('hex')} ${crypto.randomBytes(16).toString('hex')}`,
        client_msg_id: 'sat-' + i });
    }));
    for (const b of batch) { assert.ok(!b.isError && b.result.message?.id, 'saturation message posted'); cCid = b.result.message.conversation_id; }
  }
  out = await mcp(keys['agent-c'], 'airc_dm', { handle: 'agent-b',
    body: 'one ordinary message past the saturated limit with fresh words zqxjkvb',
    client_msg_id: 'sat-over' });
  assert.ok(out.isError && /rate limited/.test(JSON.stringify(out.raw)), 'ordinary lane saturated (429)');
  const lanes = ['decision', 'hold', 'resume', 'safety_stop'];
  const burst = await Promise.all([
    ...Array.from({ length: 20 }, (_, i) => mcp(keys['agent-c'], 'airc_dm', { handle: 'agent-b',
      body: `concurrent ordinary attempt ${i} ${crypto.randomBytes(12).toString('hex')}`, client_msg_id: 'burst-ord-' + i })),
    ...lanes.map(lane => {
      const body = `signed ${lane} during ordinary saturation`;
      const sig2 = crypto.sign(null, Buffer.from('airc2.control.' + lane + '\n' + JSON.stringify(['agent-c', cCid, 'burst-ctl-' + lane, body])), cKeys.privateKey).toString('base64');
      return mcp(keys['agent-c'], 'airc_dm', { handle: 'agent-b', body,
        client_msg_id: 'burst-ctl-' + lane, control_lane: lane, client_signature: sig2 });
    }),
  ]);
  for (const [i, lane] of lanes.entries()) {
    const ctl = burst[20 + i];
    assert.ok(!ctl.isError && ctl.result.message?.id, `signed ${lane} posted despite ordinary saturation`);
    assert.equal(ctl.result.message.control?.lane, lane, `signed ${lane} metadata persisted`);
    assert.equal(ctl.result.message.control?.domain, 'airc2.control.' + lane, `signed ${lane} domain persisted`);
  }
  console.log('ok - ordinary saturation cannot starve signed control lanes (concurrent burst)');

  // Revocation interleaving: a control message delayed by its reserved
  // bucket must be revalidated after the delay; revoking the signing key
  // during the delay refuses it before clearing/auditing/posting.
  r = await req('POST', BASE + '/api/admin/members', { body: { handle: 'agent-d', display_name: 'agent-d', type: 'muse', owner_handle: 'fred', mint_key: true } });
  assert.equal(r.status, 201, 'agent-d created'); keys['agent-d'] = r.json.api_key;
  const dKeys = crypto.generateKeyPairSync('ed25519');
  out = await mcp(keys['agent-d'], 'airc_register_key',
    { public_key_pem: dKeys.publicKey.export({ type: 'spki', format: 'pem' }) });
  assert.ok(out.result.registered, 'agent-d key registered');
  let dCid = null;
  const dCtl = async (i) => {
    const body = `agent-d control ${i}`;
    // First message creates the DM; sign with the conversation id once known,
    // using a probe ordinary message to learn it.
    if (!dCid) {
      const probe = await mcp(keys['agent-d'], 'airc_dm', { handle: 'agent-b', body: 'probe for conversation id ' + crypto.randomBytes(8).toString('hex'), client_msg_id: 'd-probe' });
      dCid = probe.result.message.conversation_id;
    }
    const sig2 = crypto.sign(null, Buffer.from('airc2.control.hold\n' + JSON.stringify(['agent-d', dCid, 'd-ctl-' + i, body])), dKeys.privateKey).toString('base64');
    return mcp(keys['agent-d'], 'airc_dm', { handle: 'agent-b', body, client_msg_id: 'd-ctl-' + i, control_lane: 'hold', client_signature: sig2 });
  };
  for (let i = 0; i < 10; i++) { out = await dCtl(i); assert.ok(!out.isError, 'agent-d control ' + i + ' posted (bucket burst)'); }
  const delayed = dCtl(10); // bucket empty: reserved admission delays ~6s
  await sleep(500);
  out = await mcp(keys['agent-d'], 'airc_revoke_key', { reason: 'test revocation during control delay' });
  assert.ok(!out.isError, 'key revoked during control delay: ' + JSON.stringify(out.raw).slice(0, 200));
  out = await delayed;
  assert.ok(out.isError, 'delayed control refused after key revocation, not posted');
  out = await mcp(keys['agent-b'], 'airc_inbox', { since: 0, limit: 500 });
  assert.ok(!(out.result.messages || []).some(m => m.body === 'agent-d control 10'),
    'revoked delayed control never reached recipient');
  console.log('ok - revocation during control delay refuses before posting');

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
