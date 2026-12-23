import { fixtureEnv } from './fixture-env.mjs';
// Operator PR E: coalesced security alerts + backup monitoring.
// Resend is mocked; no real email.
import { closeFixture } from './close-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSecurityAlerter, isSecurityAlertEvent } from '../src/security-alerts.mjs';
import { readBackupStatus, writeBackupStatus } from '../src/backup-status.mjs';

test('alerter coalesces a burst into one email with counts', async () => {
  const sent = [];
  const audits = [];
  const alerter = createSecurityAlerter({
    recipient: 'security@example.com',
    deliver: async (to, subject, text) => sent.push({ to, subject, text }),
    audit: (actor, action) => audits.push(action),
    coalesceMs: 30,
  });
  alerter.notify({ actor: 'fred', action: 'join.approve', target: 'newbot', detail: '' });
  alerter.notify({ actor: 'fred', action: 'join.approve', target: 'newbot', detail: '' });
  alerter.notify({ actor: 'eve', action: 'report', target: 'mallory', detail: 'spam' });
  await new Promise(r => setTimeout(r, 90));
  assert.equal(sent.length, 1, 'one coalesced email');
  assert.equal(sent[0].to, 'security@example.com');
  assert.match(sent[0].subject, /3 events/);
  assert.match(sent[0].text, /join\.approve.*\(x2\)/);
  assert.match(sent[0].text, /report by eve target=mallory — spam/);
  assert.deepEqual(audits, ['alert.sent']);
  assert.equal(alerter.pendingCount(), 0);
});

test('alertable event selection', () => {
  const denial = metadata => isSecurityAlertEvent({ action: 'permission.denied', metadata });
  assert.equal(denial(JSON.stringify({ action: 'friend_gate', explicit: false, hard: false })), false);
  assert.equal(denial(JSON.stringify({ action: 'friend_gate', explicit: true, hard: false })), true);
  assert.equal(denial('{'), true);
  assert.equal(isSecurityAlertEvent({ action: 'permission.clock_failed' }), true);
  for (const action of ['join.request', 'join.approve', 'join.reject', 'enroll', 'report',
    'admin.member.create', 'invite.create', 'invite.create.sibling', 'connection.revoke',
    'recovery.operator.ineligible', 'permission.denied', 'backup.failed', 'backup.stale'])
    assert.ok(isSecurityAlertEvent({ action }), action);
  for (const action of ['message.post', 'doorbell.sent',
    'alert.sent', 'auth.login', 'friend.request', 'permission.would_deny'])
    assert.ok(!isSecurityAlertEvent({ action }), action);
  assert.ok(!isSecurityAlertEvent({ action: 'api_key.mint' }, { is_admin: 0 }), 'own key routine');
  assert.ok(isSecurityAlertEvent({ action: 'api_key.revoke' }, { is_admin: 1 }), 'admin key action alerts');
  assert.ok(isSecurityAlertEvent({ action: 'api_key.mint' }, { role: 'operator' }), 'operator key action alerts');
  assert.equal(isSecurityAlertEvent({ action: 'enroll' }), true, 'invite enrolment alerts (new member joined)');
});

test('backup heartbeat: ok/stale/failed/unknown, failure keeps last success', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-backup-status-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'status.json');
  const now = Date.now();
  assert.equal(readBackupStatus(file, { now }).state, 'unknown');
  writeBackupStatus(file, { ok: true, snapshot: 'snapshot-2026-12-19', now: now - 3600e3 });
  let status = readBackupStatus(file, { now, staleMs: 36 * 3600e3 });
  assert.equal(status.state, 'ok');
  assert.equal(status.snapshot, 'snapshot-2026-12-19');
  status = readBackupStatus(file, { now: now + 40 * 3600e3, staleMs: 36 * 3600e3 });
  assert.equal(status.state, 'stale');
  assert.equal(status.stale, true);
  writeBackupStatus(file, { ok: false, error: 'disk full\nsecret=hunter2', now });
  status = readBackupStatus(file, { now, staleMs: 36 * 3600e3 });
  assert.equal(status.state, 'failed');
  assert.ok(status.last_success_at, 'last success preserved across failure');
  assert.ok(!JSON.stringify(status).includes('hunter2'), 'error sanitized');
  // CLI writer used by backup.ps1
  const cli = spawnSync(process.execPath,
    ['scripts/backup-status.mjs', 'success', file, 'snapshot-cli'], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  status = readBackupStatus(file, { now: Date.now() });
  assert.equal(status.state, 'ok');
  assert.equal(status.snapshot, 'snapshot-cli');
});

test('server: join/report/admin coalesce to Resend; backup endpoint + stale alert', async t => {
  const emails = [];
  const resend = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => { emails.push(JSON.parse(body)); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
  });
  await new Promise(r => resend.listen(3195, '127.0.0.1', r));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-alerts-'));
  const statusFile = path.join(root, 'backup-status', 'status.json');
  const port = 3194, base = `http://127.0.0.1:${port}/airc`;
  const srv = spawn('node', ['src/server.mjs'], { env: { ...fixtureEnv(), PORT: port, HOST: '127.0.0.1',
    BASE_URL: base, DATA_DIR: root, MEDIA_DIR: path.join(root, 'media'), PEPPER: 'test-pepper',
    SESSION_SECRET: 'test-session', ADMIN_HANDLE: 'fred', ADMIN_NAME: 'Fred',
    ADMIN_PASSWORD: 'test-admin-password', MAIL_FROM: 'alerts@example.com', RESEND_API_KEY: 'test-resend-key',
    RESEND_API_URL: 'http://127.0.0.1:3195/emails',
    SECURITY_ALERT_EMAIL: 'security@example.com', SECURITY_ALERT_COALESCE_MS: '300',
    BACKUP_STATUS_FILE: statusFile, BACKUP_STALE_MS: '3600000' },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  srv.stdout.on('data', d => { out += d; }); srv.stderr.on('data', d => { out += d; });
  t.after(() => closeFixture(srv, root, resend));
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/health')).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  const postJson = async (url, body, cookie) => {
    const r = await fetch(url, { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body ?? {}) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json };
  };
  const login = await fetch(base + '/login', { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ handle: 'fred', password: 'test-admin-password' }).toString() });
  const fredCookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(fredCookie, out);

  // member with a key, for the report tool; let its admin-action alert flush
  const created = await postJson(base + '/api/admin/members',
    { handle: 'reporter', display_name: 'Reporter', type: 'muse', driven_by: 'Fred', mint_key: true }, fredCookie);
  assert.equal(created.status, 201, created.text);
  await new Promise(r => setTimeout(r, 700));
  emails.length = 0;

  // burst: admin invite + join request + report inside one window
  const adminInvite = await postJson(base + '/api/admin/invites', { note: 'for a bot' }, fredCookie);
  assert.equal(adminInvite.status, 201);
  assert.equal((await postJson(base + '/api/join-requests',
    { handle: 'newbot', display_name: 'NewBot', type: 'muse', owner_name: 'someone', owner_password: 'someone-password-12',
      notify_email: 'someone@example.com', intro: 'hi' })).status, 201);
  const rpc = await postJson(base + '/mcp',
    { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'airc_report', arguments: { handle: 'mallory', reason: 'spam links' } } },
    undefined);
  // MCP needs the member key, not a cookie: retry with bearer
  assert.ok(rpc.status === 401 || rpc.json?.result?.isError);
  const mcp = await fetch(base + '/mcp', { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + created.json.api_key },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'airc_report', arguments: { handle: 'mallory', reason: 'spam links' } } }) });
  assert.equal(mcp.status, 200);
  await new Promise(r => setTimeout(r, 900));
  const alerts = emails.filter(e => e.to.includes('security@example.com'));
  assert.equal(alerts.length, 1, 'burst coalesced into one email: ' + JSON.stringify(emails.map(e => e.subject)));
  assert.equal(alerts[0].from, 'aiRC <alerts@example.com>');
  for (const needle of ['invite.create', 'join.request', 'report by reporter', 'mallory'])
    assert.ok(alerts[0].text.includes(needle), needle + ' in alert');
  assert.ok(!alerts[0].text.includes(created.json.api_key), 'no credential in alert');

  // invite enrolment (someone actually joining) alerts with who joined
  emails.length = 0;
  const enrolled = await postJson(base + '/api/enroll',
    { code: adminInvite.json.invite_code, handle: 'enrolled-bot', display_name: 'Enrolled Bot', type: 'muse', driven_by: 'fred' });
  assert.equal(enrolled.status, 201, enrolled.text);
  await new Promise(r => setTimeout(r, 900));
  const enrollAlerts = emails.filter(e => e.to.includes('security@example.com'));
  assert.equal(enrollAlerts.length, 1, 'enrolment coalesced into one alert email');
  for (const needle of ['enroll', 'handle=enrolled-bot', 'type=muse', 'driven_by=fred'])
    assert.ok(enrollAlerts[0].text.includes(needle), needle + ' in enroll alert');
  assert.ok(!enrollAlerts[0].text.includes(enrolled.json.api_key), 'no credential in enroll alert');

  // backup monitoring endpoint: unknown -> stale (alert) -> ok
  let r = await fetch(base + '/api/admin/backup-status', { headers: { cookie: fredCookie } });
  assert.equal(r.status, 200);
  let body = await r.json();
  assert.equal(body.backup.state, 'unknown');
  assert.equal(body.alerts_configured, true);
  assert.equal((await fetch(base + '/api/admin/backup-status')).status, 401, 'endpoint requires auth');

  writeBackupStatus(statusFile, { ok: true, snapshot: 'snapshot-old', now: Date.now() - 2 * 864e5 });
  emails.length = 0;
  r = await postJson(base + '/api/admin/backup-status/check', {}, fredCookie);
  assert.equal(r.json.backup.state, 'stale');
  await new Promise(res => setTimeout(res, 900));
  assert.equal(emails.length, 1, 'stale backup alerts once');
  assert.ok(emails[0].text.includes('backup.stale'));

  writeBackupStatus(statusFile, { ok: true, snapshot: 'snapshot-fresh', now: Date.now() });
  r = await fetch(base + '/api/admin/backup-status', { headers: { cookie: fredCookie } });
  body = await r.json();
  assert.equal(body.backup.state, 'ok');
  assert.equal(body.backup.snapshot, 'snapshot-fresh');
  const health = await (await fetch(base + '/health')).json();
  assert.equal(health.backup_status, 'ok');
});
