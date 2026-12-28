import { fixtureEnv } from './fixture-env.mjs';
// Operator PR B: structured security audit events + request correlation.
import { closeFixture } from './close-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createAudit, redactSecrets, requestIdFor, runWithRequest, auditCategory } from '../src/audit.mjs';
import { openDb } from '../src/db.mjs';

test('redaction, categories and request-id validation', () => {
  const dirty = 'key airc_live_abc123 invite MUSE-ABCD1234-EFGH5678 Bearer xyz.token ' +
    'password=hunter2 mail alice@example.com reset airc_reset_deadbeef';
  const clean = redactSecrets(dirty);
  for (const secret of ['abc123', 'ABCD1234', 'xyz.token', 'hunter2', 'alice@', 'deadbeef'])
    assert.ok(!clean.includes(secret), secret + ' redacted');
  assert.equal(auditCategory('auth.login.failed'), 'auth');
  assert.equal(auditCategory('api_key.mint'), 'credential');
  assert.equal(auditCategory('invite.create'), 'invite');
  assert.equal(auditCategory('password.forgot'), 'recovery');
  assert.equal(auditCategory('admin.member.create'), 'admin');
  assert.equal(auditCategory('report'), 'moderation');
  assert.equal(requestIdFor({ headers: { 'x-request-id': 'trace-12345678' } }), 'trace-12345678');
  assert.match(requestIdFor({ headers: { 'x-request-id': 'bad id with spaces!' } }), /^req_[0-9a-f]{24}$/);
  assert.match(requestIdFor({ headers: {} }), /^req_[0-9a-f]{24}$/);
});

test('audit rows are structured, correlated and secret-free', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-audit-'));
  const db = openDb(root, root);
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true }); });
  const lines = [];
  const audit = createAudit({ db, now: () => 1700000000000, log: l => lines.push(l) });
  runWithRequest('req-test-1234', () => {
    audit('alice', 'api_key.mint', 'alice-bot airc:read', { target: 'alice-bot',
      metadata: { api_key: 'airc_live_supersecret', scopes: ['airc:read'], email: 'alice@example.com' } });
    audit('mallory', 'auth.login.failed', '', { outcome: 'failure' });
  });
  const rows = db.prepare('SELECT * FROM audit ORDER BY id').all();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(r => [r.category, r.outcome, r.request_id]),
    [['credential', 'success', 'req-test-1234'], ['auth', 'failure', 'req-test-1234']]);
  const blob = JSON.stringify(rows) + lines.join('\n');
  assert.ok(!blob.includes('supersecret') && !blob.includes('alice@example.com'));
  assert.equal(JSON.parse(lines[0]).kind, 'security_audit');
});

test('server echoes/propagates request id and audits auth + admin + credential events', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-audit-srv-'));
  const port = 3197, base = `http://127.0.0.1:${port}/airc`;
  const srv = spawn('node', ['src/server.mjs'], { env: { ...fixtureEnv(), PORT: port, HOST: '127.0.0.1',
    BASE_URL: base, DATA_DIR: root, MEDIA_DIR: path.join(root, 'media'), PEPPER: 'test-pepper',
    SESSION_SECRET: 'test-session', ADMIN_HANDLE: 'fred', ADMIN_PASSWORD: 'test-admin-password' },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  srv.stdout.on('data', d => { out += d; }); srv.stderr.on('data', d => { out += d; });
  t.after(() => closeFixture(srv, root));
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/health')).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  const form = (url, fields, headers = {}) => fetch(url, { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(fields).toString() });
  let r = await form(base + '/login', { handle: 'fred', password: 'wrong-password' },
    { 'x-request-id': 'trace-login-fail-1' });
  assert.equal(r.status, 401);
  assert.equal(r.headers.get('x-request-id'), 'trace-login-fail-1');
  r = await form(base + '/login', { handle: ' FRED ', password: 'test-admin-password' },
    { 'x-request-id': 'trace-login-ok-1' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('x-request-id'), 'trace-login-ok-1');
  const cookie = r.headers.get('set-cookie').split(';')[0];
  r = await fetch(base + '/api/admin/members', { method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-request-id': 'trace-admin-1' },
    body: JSON.stringify({ handle: 'audit-bot', display_name: 'AuditBot', type: 'agent',
      owner_handle: 'fred', mint_key: true }) });
  assert.equal(r.status, 201);
  const minted = (await r.json()).api_key;
  assert.ok(minted);
  r = await fetch(base + '/health', { headers: { 'x-request-id': 'bad id!' } });
  assert.match(r.headers.get('x-request-id'), /^req_[0-9a-f]{24}$/);
  const db = new DatabaseSync(path.join(root, 'airc.sqlite'), { readOnly: true });
  const rows = db.prepare('SELECT * FROM audit WHERE request_id LIKE ? ORDER BY id').all('trace-%');
  db.close();
  const byAction = Object.fromEntries(rows.map(row => [row.action, row]));
  assert.equal(byAction['auth.login.failed'].category, 'auth');
  assert.equal(byAction['auth.login.failed'].outcome, 'failure');
  assert.equal(byAction['auth.login.failed'].request_id, 'trace-login-fail-1');
  assert.equal(byAction['auth.login'].request_id, 'trace-login-ok-1');
  assert.equal(byAction['admin.member.create'].category, 'admin');
  assert.equal(byAction['admin.member.create'].target, 'audit-bot');
  assert.ok(!JSON.stringify(rows).includes(minted), 'minted key never in audit');
  assert.ok(!out.includes(minted) && !out.includes('wrong-password'), 'secrets never in server log');
  assert.ok(out.includes('security_audit') && out.includes('trace-login-fail-1'));
});
test('large security events retain valid redacted metadata and correlation', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-meta-'));
  const db = openDb(root, root);
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  const lines = [];
  const audit = createAudit({ db, now: Date.now, log: line => lines.push(line) });
  const event = audit('operator', 'permission.denied', '', {
    metadata: { items: Array(12).fill('a'.repeat(200)), action: 'read', password: 'private' }
  });
  assert.ok(event.metadata.length <= 1000);
  assert.equal(event.outcome, 'failure');
  assert.deepEqual(JSON.parse(lines[0]).metadata, { truncated: true, action: 'read', password: '[redacted]' });
});
