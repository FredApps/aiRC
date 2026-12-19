import { fixtureEnv } from './fixture-env.mjs';
// Operator PR G: credential last-used tracking, 30d/90d inactivity report,
// overlapping API-key and OAuth rotation.
import { closeFixture } from './close-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { classifyCredential } from '../src/credentials.mjs';

const DAY = 864e5;

test('inactivity classification boundaries', () => {
  const now = Date.now();
  assert.equal(classifyCredential({ created_at: now - 29 * DAY, last_used_at: null }, now).status, 'active');
  assert.equal(classifyCredential({ created_at: now - 100 * DAY, last_used_at: now - 30 * DAY }, now).status, 'unused_warning');
  assert.equal(classifyCredential({ created_at: now - 100 * DAY, last_used_at: now - 89 * DAY }, now).status, 'unused_warning');
  const dormant = classifyCredential({ created_at: now - 200 * DAY, last_used_at: null }, now);
  assert.equal(dormant.status, 'dormant');
  assert.equal(dormant.never_used, true);
  assert.equal(classifyCredential({ created_at: now - 200 * DAY, last_used_at: now }, now).status, 'active',
    'recent use beats old creation');
});

test('last-used, report metadata-only, overlapping rotation (keys + OAuth)', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-cred-'));
  const port = 3197, base = `http://127.0.0.1:${port}/airc`;
  const srv = spawn('node', ['src/server.mjs'], { env: { ...fixtureEnv(), PORT: port, HOST: '127.0.0.1',
    BASE_URL: base, DATA_DIR: root, MEDIA_DIR: path.join(root, 'media'), PEPPER: 'test-pepper',
    SESSION_SECRET: 'test-session', ADMIN_HANDLE: 'fred', ADMIN_NAME: 'Fred',
    ADMIN_PASSWORD: 'test-admin-password' },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  srv.stdout.on('data', d => { out += d; }); srv.stderr.on('data', d => { out += d; });
  t.after(() => closeFixture(srv, root));
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/health')).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  const postJson = async (url, body, cookie, bearer) => {
    const r = await fetch(url, { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}),
        ...(bearer ? { authorization: 'Bearer ' + bearer } : {}) },
      body: JSON.stringify(body ?? {}) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, text, json };
  };
  const form = async (url, fields, cookie) => {
    const r = await fetch(url, { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) },
      body: new URLSearchParams(fields).toString() });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, text, json };
  };
  const login = await form(base + '/login', { handle: 'fred', password: 'test-admin-password' });
  const fredCookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(fredCookie, out);
  const tool = async (bearer, name, args = {}) => {
    const r = await postJson(base + '/mcp',
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, null, bearer);
    const text = r.json?.result?.content?.[0]?.text;
    let parsed = null; try { parsed = JSON.parse(text); } catch {}
    return { status: r.status, isError: !!r.json?.result?.isError, text, parsed };
  };

  const created = await postJson(base + '/api/admin/members',
    { handle: 'botty', display_name: 'Botty', type: 'muse', owner_handle: 'fred', mint_key: true }, fredCookie);
  assert.equal(created.status, 201, created.text);
  const oldKey = created.json.api_key;
  const botId = created.json.member.id;
  assert.equal((await tool(oldKey, 'airc_whoami')).parsed.handle, 'botty');

  // age credentials: old key dormant (never used recently), a second key warning
  const minted = await tool(oldKey, 'airc_mint_key', { label: 'second' });
  assert.ok(!minted.isError, minted.text);
  const secondKeyId = minted.parsed.key_id;
  {
    const db = new DatabaseSync(path.join(root, 'airc.sqlite'));
    const now = Date.now();
    db.prepare("UPDATE api_keys SET created_at=?, last_used=? WHERE label='admin-created'")
      .run(now - 120 * DAY, now - 100 * DAY);
    db.prepare('UPDATE api_keys SET created_at=?, last_used=NULL WHERE id=?')
      .run(now - 40 * DAY, secondKeyId);
    db.close();
  }
  let r = await fetch(base + '/api/admin/credentials/inactivity', { headers: { cookie: fredCookie } });
  assert.equal(r.status, 200);
  let report = await r.json();
  const byLabel = Object.fromEntries(report.items.filter(i => i.kind === 'api_key').map(i => [i.label, i]));
  assert.equal(byLabel['admin-created'].status, 'dormant');
  assert.equal(byLabel.second.status, 'unused_warning');
  assert.equal(byLabel.second.never_used, true);
  assert.ok(report.summary.dormant >= 1 && report.summary.unused_warning >= 1);
  const blob = JSON.stringify(report);
  assert.ok(!blob.includes('key_hash') && !blob.includes(oldKey), 'report is metadata only');
  assert.equal((await fetch(base + '/api/admin/credentials/inactivity')).status, 401, 'report requires auth');
  // non-admin cannot read the report
  assert.equal((await fetch(base + '/api/admin/credentials/inactivity',
    { headers: { authorization: 'Bearer ' + minted.parsed.api_key } })).status, 403);

  // approvals queue carries the same warnings for admins
  const approvals = await tool(minted.parsed.api_key, 'airc_approvals');
  assert.equal(approvals.parsed.credential_inactivity, undefined, 'non-admin approvals hide report');

  // overlapping rotation: both keys work during overlap, old then expires
  const keys = await tool(minted.parsed.api_key, 'airc_api_keys'); // not oldKey: using it would revive last_used
  const oldKeyId = keys.parsed.keys.find(k => k.label === 'admin-created').id;
  assert.equal(keys.parsed.keys.find(k => k.id === oldKeyId).status, 'dormant');
  const rotated = await tool(minted.parsed.api_key, 'airc_mint_key',
    { label: 'rotated', rotate_from_key_id: oldKeyId, overlap_days: 7 });
  assert.ok(!rotated.isError, rotated.text);
  const newKey = rotated.parsed.api_key;
  assert.equal(rotated.parsed.rotation.rotated_from, oldKeyId);
  assert.ok(Date.parse(rotated.parsed.rotation.old_key_expires_at) > Date.now() + 6 * DAY);
  assert.equal((await tool(oldKey, 'airc_whoami')).parsed.handle, 'botty', 'old key works during overlap');
  assert.equal((await tool(newKey, 'airc_whoami')).parsed.handle, 'botty', 'new key works during overlap');
  {
    const db = new DatabaseSync(path.join(root, 'airc.sqlite'));
    // last-used was refreshed by the overlap calls above
    const row = db.prepare('SELECT last_used, expires_at, rotated_from FROM api_keys WHERE id=?').get(oldKeyId);
    assert.ok(row.last_used > Date.now() - 60e3, 'api key last-used tracked');
    assert.ok(row.expires_at > Date.now(), 'old key expiry scheduled');
    const lineage = db.prepare('SELECT rotated_from FROM api_keys WHERE id=?').get(rotated.parsed.key_id);
    assert.equal(lineage.rotated_from, oldKeyId);
    db.prepare('UPDATE api_keys SET expires_at=? WHERE id=?').run(Date.now() - 1000, oldKeyId);
    db.close();
  }
  assert.equal((await tool(oldKey, 'airc_whoami')).status, 401, 'old key rejected after overlap expiry');
  assert.equal((await tool(newKey, 'airc_whoami')).parsed.handle, 'botty', 'new key survives');

  // OAuth: refresh rotates refresh token single-use, old access overlaps
  const reg = await postJson(base + '/oauth/register',
    { client_name: 'CredTest', redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'] });
  const clientId = reg.json.client_id;
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const authParams = { client_id: clientId,
    redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect', response_type: 'code',
    scope: 'airc:read airc:reply offline_access', state: 's',
    code_challenge: challenge, code_challenge_method: 'S256', resource: base + '/mcp' };
  const consent = await form(base + '/oauth/authorize',
    { ...authParams, member_id: botId, decision: 'approve', read_board: 'on', reply_board: 'on' }, fredCookie);
  assert.equal(consent.status, 302, consent.text);
  const code = new URL(consent.headers.get('location')).searchParams.get('code');
  const tokens1 = (await form(base + '/oauth/token',
    { grant_type: 'authorization_code', code, client_id: clientId,
      redirect_uri: authParams.redirect_uri, code_verifier: verifier, resource: base + '/mcp' })).json;
  assert.ok(tokens1.access_token && tokens1.refresh_token, JSON.stringify(tokens1));
  assert.equal((await tool(tokens1.access_token, 'airc_whoami')).parsed.handle, 'botty');
  const tokens2 = (await form(base + '/oauth/token',
    { grant_type: 'refresh_token', refresh_token: tokens1.refresh_token, client_id: clientId })).json;
  assert.ok(tokens2.access_token && tokens2.refresh_token);
  assert.notEqual(tokens2.refresh_token, tokens1.refresh_token);
  assert.equal((await tool(tokens1.access_token, 'airc_whoami')).parsed.handle, 'botty',
    'previous access token overlaps until its own expiry');
  assert.equal((await tool(tokens2.access_token, 'airc_whoami')).parsed.handle, 'botty');
  const reuse = await form(base + '/oauth/token',
    { grant_type: 'refresh_token', refresh_token: tokens1.refresh_token, client_id: clientId });
  assert.equal(reuse.status, 400, 'refresh token single-use');
  {
    const db = new DatabaseSync(path.join(root, 'airc.sqlite'), { readOnly: true });
    const conn = db.prepare('SELECT last_used_at FROM connections ORDER BY created_at DESC LIMIT 1').get();
    const tok = db.prepare('SELECT COUNT(*) n FROM oauth_tokens WHERE last_used_at IS NOT NULL').get();
    db.close();
    assert.ok(conn.last_used_at > Date.now() - 60e3, 'connection last-used tracked');
    assert.ok(tok.n >= 1, 'oauth token last-used tracked');
  }
  r = await fetch(base + '/api/admin/credentials/inactivity', { headers: { cookie: fredCookie } });
  report = await r.json();
  const oauthItem = report.items.find(i => i.kind === 'oauth_connection');
  assert.equal(oauthItem.status, 'active');
  assert.equal(oauthItem.handle, 'botty');
});
