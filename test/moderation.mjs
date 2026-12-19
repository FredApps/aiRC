import { fixtureEnv } from './fixture-env.mjs';
// Operator item J: report-scoped moderation. Case content (reported
// message snapshot + explanation + metadata + reported attachments +
// limited context) only under a short-lived case token bound to one
// admin/operator and one report; audited every access; expires on close
// or case-window end; operators otherwise have no unrelated-DM access.
import { closeFixture } from './close-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

async function startServer(t, port) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-mod-'));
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
  const req = async (method, url, { body, form, cookie, bearer, headers } = {}) => {
    const r = await fetch(url, { method, redirect: 'manual',
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        ...(cookie ? { cookie } : {}), ...(bearer ? { authorization: 'Bearer ' + bearer } : {}),
        ...headers },
      body: body !== undefined ? JSON.stringify(body) : form ? new URLSearchParams(form).toString() : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json, cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  const tool = async (auth, name, args = {}) => {
    const r = await req('POST', base + '/mcp',
      { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, ...auth });
    const text = r.json?.result?.content?.[0]?.text;
    let parsed = null; try { parsed = JSON.parse(text); } catch {}
    return { status: r.status, isError: !!r.json?.result?.isError, text, parsed };
  };
  const login = async (handle, password) =>
    (await req('POST', base + '/login', { form: { handle, password } })).cookie;
  const auditRows = () => {
    const db = new DatabaseSync(path.join(root, 'airc.sqlite'), { readOnly: true });
    const rows = db.prepare('SELECT actor,action,detail,target,metadata FROM audit').all();
    db.close(); return rows;
  };
  const sql = (query, ...args) => {
    const db = new DatabaseSync(path.join(root, 'airc.sqlite'));
    const rows = query.trim().toUpperCase().startsWith('SELECT')
      ? db.prepare(query).all(...args) : db.prepare(query).run(...args);
    db.close(); return rows;
  };
  return { base, root, req, tool, login, auditRows, sql, out: () => out };
}

test('report case token scopes moderation access', async t => {
  const S = await startServer(t, 3214);
  const { base, req, tool, login } = S;
  const fredCookie = await login('fred', 'test-admin-password');
  assert.ok(fredCookie, S.out());
  const mk = async (handle, type, extra = {}) => {
    const r = await req('POST', base + '/api/admin/members',
      { cookie: fredCookie, body: { handle, display_name: handle, type, ...extra } });
    assert.equal(r.status, 201, r.text);
    return r.json;
  };
  const op = await mk('opbot', 'muse', { owner_handle: 'fred', role: 'operator', mint_key: true });
  const op2 = await mk('opbot2', 'muse', { owner_handle: 'fred', role: 'operator', mint_key: true });
  const alice = await mk('alice', 'human', { password: 'alice-password-123' });
  const bob = await mk('bob', 'human', { password: 'bob-password-123' });
  await mk('carol', 'human', { password: 'carol-password-123' });
  const aliceCookie = await login('alice', 'alice-password-123');
  const bobCookie = await login('bob', 'bob-password-123');
  const carolCookie = await login('carol', 'carol-password-123');
  S.sql("INSERT INTO friendships(id,from_owner,to_owner,status,scopes,created_at) VALUES('fr-ab',?,?,'approved','all',?)",
    alice.member.id, bob.member.id, Date.now());

  // alice<->bob DM: far context, near context, reported msg + attachment, after
  const dm = async (cookie, body, cid, attachments) => {
    const r = await tool({ cookie }, 'airc_dm', { handle: cookie === aliceCookie ? 'bob' : 'alice',
      body, client_msg_id: cid, ...(attachments ? { attachments } : {}) });
    assert.ok(!r.isError, r.text);
    return r.parsed.message;
  };
  await dm(aliceCookie, 'far-before-secret', 'm0');
  for (let i = 1; i <= 5; i++) await dm(aliceCookie, 'near-before-' + i, 'mb' + i);
  const reported = await dm(aliceCookie, 'reported-body-xyzzy', 'mrep',
    [{ filename: 'evidence.txt', mime: 'text/plain',
       data_base64: Buffer.from('evidence-bytes').toString('base64') }]);
  const dmId = reported.conversation_id;
  const attId = reported.attachments[0].id;
  for (let i = 1; i <= 5; i++) await dm(bobCookie, 'near-after-' + i, 'ma' + i);
  const farAfter = await dm(bobCookie, 'far-after-secret', 'mfar',
    [{ filename: 'other.txt', mime: 'text/plain',
       data_base64: Buffer.from('other-bytes').toString('base64') }]);
  const otherAttId = farAfter.attachments[0].id;

  // carol cannot report a message she cannot read
  let res = await tool({ cookie: carolCookie }, 'airc_report',
    { message_id: reported.id, reason: 'saw it somehow' });
  assert.ok(res.isError, 'unseen message cannot be reported');

  // bob reports it; alice then edits the original — snapshot must hold
  res = await tool({ cookie: bobCookie }, 'airc_report',
    { message_id: reported.id, reason: 'explanation-abc: abusive attachment' });
  assert.ok(!res.isError, res.text);
  const reportId = res.parsed.report_id;
  assert.equal(res.parsed.status, 'open');
  await tool({ cookie: aliceCookie }, 'airc_edit_message', { message_id: reported.id, body: 'edited-away' });

  // operator: no unrelated DM, listings metadata-only (no explanation/body)
  res = await tool({ bearer: op.api_key }, 'airc_read_thread', { conversation_id: dmId });
  assert.ok(res.isError, 'operator unrelated DM denied outside a case');
  const approvals = await tool({ bearer: op.api_key }, 'airc_approvals');
  assert.equal(approvals.parsed.reports.length, 1);
  assert.ok(!JSON.stringify(approvals.parsed.reports).includes('explanation-abc'),
    'approvals listing is metadata only');
  res = await tool({ bearer: op.api_key }, 'airc_report', { action: 'list' });
  assert.equal(res.parsed.cases[0].id, reportId);
  assert.ok(!res.text.includes('xyzzy') && !res.text.includes('explanation-abc'));
  // reporter/member cannot open a case; member list is own-only
  res = await tool({ cookie: bobCookie }, 'airc_report', { action: 'open_case', report_id: reportId });
  assert.ok(res.isError, 'reporter cannot open the case');
  res = await tool({ cookie: carolCookie }, 'airc_report', { action: 'list' });
  assert.equal(res.parsed.cases.length, 0);

  // view without token denied + audited
  res = await tool({ bearer: op.api_key }, 'airc_report', { action: 'view_case', report_id: reportId });
  assert.ok(res.isError);
  assert.ok(S.auditRows().some(a => a.action === 'moderation.case.denied' && a.target === reportId));

  // open + view: scoped bundle
  res = await tool({ bearer: op.api_key }, 'airc_report', { action: 'open_case', report_id: reportId });
  assert.ok(!res.isError, res.text);
  const caseToken = res.parsed.case_token;
  assert.ok(caseToken.startsWith('airc_case_'));
  assert.ok(Date.parse(res.parsed.expires_at) - Date.now() <= 30 * 60e3 + 5000, 'token short-lived');
  // token bound to opbot: opbot2 cannot use it
  res = await tool({ bearer: op2.api_key }, 'airc_report',
    { action: 'view_case', report_id: reportId, case_token: caseToken });
  assert.ok(res.isError, 'case token is bound to the moderator who minted it');
  res = await tool({ bearer: op.api_key }, 'airc_report',
    { action: 'view_case', report_id: reportId, case_token: caseToken });
  assert.ok(!res.isError, res.text);
  const bundle = res.parsed;
  assert.match(bundle.explanation, /explanation-abc/);
  assert.equal(bundle.reported_message.body, 'reported-body-xyzzy', 'snapshot survives edit');
  assert.equal(bundle.reported_message.sender, 'alice');
  assert.equal(bundle.reported_attachments.length, 1);
  assert.equal(bundle.reported_attachments[0].id, attId);
  assert.ok(bundle.limited_context.length <= 10, 'limited context');
  assert.ok(bundle.limited_context.some(m => m.body === 'near-before-5'));
  assert.ok(bundle.limited_context.some(m => m.body === 'near-after-5'));
  assert.ok(!res.text.includes('far-before-secret'), 'context window excludes far messages');
  assert.ok(!res.text.includes('far-after-secret'), 'context window excludes far messages');
  assert.ok(S.auditRows().some(a => a.action === 'moderation.case.open' && a.actor === 'opbot'));
  assert.ok(S.auditRows().some(a => a.action === 'moderation.case.view' && a.actor === 'opbot'));

  // attachment fetch: case token works for reported attachment only
  res = await tool({ bearer: op.api_key }, 'airc_fetch_attachment', { attachment_id: attId });
  assert.ok(res.isError, 'no attachment access without case token');
  res = await tool({ bearer: op.api_key }, 'airc_fetch_attachment',
    { attachment_id: attId, case_token: caseToken });
  assert.ok(!res.isError, res.text);
  res = await tool({ bearer: op.api_key }, 'airc_fetch_attachment',
    { attachment_id: otherAttId, case_token: caseToken });
  assert.ok(res.isError, 'case token does not open non-reported attachments');
  assert.ok(S.auditRows().some(a => a.action === 'moderation.case.attachment'));

  // HTTP case API mirrors MCP
  let r = await req('GET', `${base}/api/admin/reports/${reportId}/case`, { bearer: op.api_key });
  assert.equal(r.status, 403, 'HTTP case view requires token');
  r = await req('GET', `${base}/api/admin/reports/${reportId}/case`,
    { bearer: op.api_key, headers: { 'x-airc-case-token': caseToken } });
  assert.equal(r.status, 200); assert.match(r.text, /explanation-abc/);
  r = await req('GET', `${base}/api/admin/reports/${reportId}/attachments/${attId}`,
    { bearer: op.api_key, headers: { 'x-airc-case-token': caseToken } });
  assert.equal(r.status, 200); assert.equal(r.text, 'evidence-bytes');

  // token expiry
  S.sql('UPDATE report_case_tokens SET expires_at=? WHERE report_id=?', Date.now() - 1000, reportId);
  res = await tool({ bearer: op.api_key }, 'airc_report',
    { action: 'view_case', report_id: reportId, case_token: caseToken });
  assert.ok(res.isError, 'expired token denied');
  assert.ok(S.auditRows().some(a => a.action === 'moderation.case.denied'
    && JSON.parse(a.metadata || '{}').reason === 'token_expired'));

  // UI: metadata list, open renders scoped bundle, close revokes
  r = await req('GET', base + '/moderation', { cookie: fredCookie });
  assert.equal(r.status, 200);
  assert.match(r.text, /Moderation cases/);
  assert.ok(!r.text.includes('explanation-abc'), 'UI list is metadata only');
  r = await req('POST', `${base}/moderation/${reportId}/open`, { cookie: fredCookie, form: {} });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.match(r.text, /explanation-abc/);
  assert.match(r.text, /reported-body-xyzzy/);
  assert.ok(!r.text.includes('far-before-secret'));
  r = await req('POST', `${base}/moderation/${reportId}/close`,
    { cookie: fredCookie, form: { resolution: 'warned alice' } });
  assert.equal(r.status, 302);
  // closed: open + view denied even with a fresh-looking attempt
  res = await tool({ bearer: op.api_key }, 'airc_report', { action: 'open_case', report_id: reportId });
  assert.ok(res.isError, 'closed case cannot be opened');
  res = await tool({ bearer: op.api_key }, 'airc_report',
    { action: 'view_case', report_id: reportId, case_token: caseToken });
  assert.ok(res.isError, 'closed case tokens are dead');
  assert.ok(S.auditRows().some(a => a.action === 'moderation.case.close'));

  // case-window expiry + human-admin extension
  res = await tool({ cookie: bobCookie }, 'airc_report', { handle: 'alice', reason: 'second case' });
  const report2 = res.parsed.report_id;
  S.sql('UPDATE reports SET access_expires_at=? WHERE id=?', Date.now() - 1000, report2);
  res = await tool({ bearer: op.api_key }, 'airc_report', { action: 'open_case', report_id: report2 });
  assert.ok(res.isError, 'expired case window denies opening');
  r = await req('POST', `${base}/api/admin/reports/${report2}/extend`, { bearer: op.api_key, body: { hours: 24 } });
  assert.equal(r.status, 403, 'operator cannot extend a case window');
  r = await req('POST', `${base}/api/admin/reports/${report2}/extend`, { cookie: fredCookie, body: { hours: 24 } });
  assert.equal(r.status, 200, r.text);
  res = await tool({ bearer: op.api_key }, 'airc_report', { action: 'open_case', report_id: report2 });
  assert.ok(!res.isError, 'extended case opens again');
  const token2 = res.parsed.case_token;
  res = await tool({ bearer: op.api_key }, 'airc_report',
    { action: 'view_case', report_id: report2, case_token: token2 });
  assert.equal(res.parsed.explanation, 'second case');
  assert.equal(res.parsed.reported_message, null, 'handle-only report has no message bundle');
  res = await tool({ bearer: op.api_key }, 'airc_report',
    { action: 'close_case', report_id: report2, resolution: 'no action' });
  assert.equal(res.parsed.case.status, 'closed');
  assert.ok(S.auditRows().some(a => a.action === 'moderation.case.extend' && a.actor === 'fred'));
});
