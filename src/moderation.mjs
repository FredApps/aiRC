// Report-scoped moderation (operator item J).
//
// A report is a case. Listing shows metadata only. The case content — the
// reported message (snapshotted at report time), the reporter's
// explanation, metadata, the reported message's attachments, and a limited
// context window around the reported message — is readable only with a
// case access token: minted for one admin/operator member and one report,
// short-lived, hashed at rest, revoked when the case closes, and dead when
// the case access window expires. Every mint, view, attachment fetch,
// denial, extension and close is audited. Outside a case token an operator
// still has no unrelated-DM access at all (see access.mjs); the token opens
// exactly this case and nothing else.
import crypto from 'node:crypto';
import { isAdminOrOperator, isHumanAdminRole } from './roles.mjs';

export const REPORT_CONTEXT_BEFORE = 5;
export const REPORT_CONTEXT_AFTER = 5;
export const REPORT_CASE_TTL_MS = 7 * 864e5;       // case access window
export const REPORT_CASE_TOKEN_TTL_MS = 30 * 60e3; // one minted token

const err = (message, status = 400) => Object.assign(new Error(message), { status });

export function createModeration({ db, audit = () => {}, now, idGen, sha, memberById,
  caseTtlMs = REPORT_CASE_TTL_MS, tokenTtlMs = REPORT_CASE_TOKEN_TTL_MS }) {

  const reportById = id => db.prepare('SELECT * FROM reports WHERE id=?').get(String(id || ''));
  const statusOf = r => r.status || 'open';
  const accessExpiresAt = r => r.access_expires_at || (r.created_at + caseTtlMs);

  // Metadata only: never the explanation, message, or attachments.
  function metadataView(r) {
    return { id: r.id, reporter: memberById(r.reporter_id)?.handle || null,
      target_handle: r.target_handle, status: statusOf(r),
      has_reported_message: !!r.message_id,
      conversation_id: r.conversation_id || undefined,
      created_at: new Date(r.created_at).toISOString(),
      access_expires_at: new Date(accessExpiresAt(r)).toISOString(),
      closed_at: r.closed_at ? new Date(r.closed_at).toISOString() : undefined,
      closed_by: r.closed_by || undefined };
  }

  function attachmentMeta(a) {
    return { id: a.id, filename: a.filename, mime: a.mime, kind: a.kind,
      size: a.size, sha256: a.sha256 };
  }
  function messageSnapshot(m) {
    const sender = memberById(m.sender_id);
    return { id: m.id, conversation_id: m.conversation_id,
      sender: sender?.handle || null, body: m.deleted ? '' : m.body,
      deleted: !!m.deleted, created_at: new Date(m.created_at).toISOString(),
      attachments: db.prepare('SELECT * FROM attachments WHERE message_id=?').all(m.id).map(attachmentMeta) };
  }

  // Reporter must be able to see a message they report; the snapshot freezes
  // the evidence against later edits/deletion.
  function createReport(auth, { handle, reason, message_id } = {}, canAccess) {
    if (!reason || !String(reason).trim()) throw err('reason (explanation) required');
    let message = null, snapshot = null, target = String(handle || '').toLowerCase() || null;
    if (message_id != null) {
      message = db.prepare('SELECT * FROM messages WHERE id=?').get(+message_id);
      if (!message) throw err('reported message not found', 404);
      if (!canAccess(auth, message.conversation_id, false, { explicit: true }))
        throw err('you can only report a message in a conversation you can read', 403);
      snapshot = messageSnapshot(message);
      target = target || snapshot.sender;
    }
    if (!target) throw err('handle or message_id required');
    const row = { id: idGen('rep_'), reporter_id: auth.member.id, target_handle: target,
      reason: String(reason).slice(0, 1000), created_at: now(),
      message_id: message?.id || null, conversation_id: message?.conversation_id || null,
      snapshot_json: snapshot ? JSON.stringify(snapshot) : null,
      access_expires_at: now() + caseTtlMs };
    db.prepare(`INSERT INTO reports(id,reporter_id,target_handle,reason,created_at,message_id,
      conversation_id,snapshot_json,status,access_expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(row.id, row.reporter_id, row.target_handle, row.reason, row.created_at,
        row.message_id, row.conversation_id, row.snapshot_json, 'open', row.access_expires_at);
    audit(auth.member.handle, 'report', row.reason.slice(0, 300),
      { target, metadata: { report_id: row.id, message_id: row.message_id } });
    return { ok: true, report_id: row.id, status: 'open',
      access_expires_at: new Date(row.access_expires_at).toISOString(),
      note: 'report recorded as a moderation case for admins/operators' };
  }

  function listCases(auth, limit = 50) {
    const rows = isAdminOrOperator(auth.member)
      ? db.prepare('SELECT * FROM reports ORDER BY created_at DESC LIMIT ?').all(limit)
      : db.prepare('SELECT * FROM reports WHERE reporter_id=? ORDER BY created_at DESC LIMIT ?')
          .all(auth.member.id, limit);
    return rows.map(metadataView);
  }

  function requireModerator(auth) {
    if (!auth || !isAdminOrOperator(auth.member))
      throw err('moderation cases are admin/operator only', 403);
  }
  function requireOpenCase(auth, reportId, action) {
    const r = reportById(reportId);
    if (!r) throw err('report case not found', 404);
    if (statusOf(r) !== 'open') {
      audit(auth.member.handle, 'moderation.case.denied', action,
        { target: r.id, outcome: 'failure', metadata: { reason: 'closed' } });
      throw err('report case is closed; case access has expired', 410);
    }
    if (accessExpiresAt(r) <= now()) {
      audit(auth.member.handle, 'moderation.case.denied', action,
        { target: r.id, outcome: 'failure', metadata: { reason: 'case_expired' } });
      throw err('report case access window has expired (a human admin can extend it)', 410);
    }
    return r;
  }

  // Mint a case access token bound to this moderator + this report.
  function openCase(auth, reportId) {
    requireModerator(auth);
    const r = requireOpenCase(auth, reportId, 'open');
    const token = 'airc_case_' + crypto.randomBytes(32).toString('base64url');
    const expires = Math.min(now() + tokenTtlMs, accessExpiresAt(r));
    db.prepare(`INSERT INTO report_case_tokens(id,report_id,member_id,token_hash,created_at,expires_at)
      VALUES(?,?,?,?,?,?)`)
      .run(idGen('case_'), r.id, auth.member.id, sha('report-case:' + token), now(), expires);
    audit(auth.member.handle, 'moderation.case.open', '',
      { target: r.id, metadata: { expires_at: new Date(expires).toISOString() } });
    return { report_id: r.id, case_token: token,
      expires_at: new Date(expires).toISOString(),
      scope: 'reported message + explanation + metadata + reported attachments + limited context only',
      note: 'token shown once, bound to you and this case; every access is audited' };
  }

  // Validate a presented token; audits denials. Returns the report row.
  function validateToken(auth, reportId, token, action) {
    requireModerator(auth);
    const r = reportById(reportId);
    if (!r) throw err('report case not found', 404);
    const deny = reason => {
      audit(auth.member.handle, 'moderation.case.denied', action,
        { target: r.id, outcome: 'failure', metadata: { reason } });
      throw err('case access denied: ' + reason.replaceAll('_', ' '), 403);
    };
    if (!token) deny('token_required');
    const row = db.prepare('SELECT * FROM report_case_tokens WHERE token_hash=?')
      .get(sha('report-case:' + String(token)));
    if (!row) deny('unknown_token');
    if (row.report_id !== r.id) deny('wrong_case');
    if (row.member_id !== auth.member.id) deny('wrong_member');
    if (row.revoked_at) deny('revoked');
    if (statusOf(r) !== 'open') deny('closed');
    if (accessExpiresAt(r) <= now()) deny('case_expired');
    if (row.expires_at <= now()) deny('token_expired');
    db.prepare('UPDATE report_case_tokens SET uses=uses+1, last_used_at=? WHERE id=?')
      .run(now(), row.id);
    return r;
  }

  function limitedContext(r) {
    if (!r.message_id || !r.conversation_id) return [];
    const before = db.prepare(`SELECT * FROM messages WHERE conversation_id=? AND id<?
      ORDER BY id DESC LIMIT ?`).all(r.conversation_id, r.message_id, REPORT_CONTEXT_BEFORE).reverse();
    const after = db.prepare(`SELECT * FROM messages WHERE conversation_id=? AND id>?
      ORDER BY id ASC LIMIT ?`).all(r.conversation_id, r.message_id, REPORT_CONTEXT_AFTER);
    return [...before, ...after].map(m => ({ ...messageSnapshot(m),
      position: m.id < r.message_id ? 'before' : 'after' }));
  }

  // The scoped bundle. Audited on every single view.
  function viewCase(auth, reportId, token) {
    const r = validateToken(auth, reportId, token, 'view');
    audit(auth.member.handle, 'moderation.case.view', '',
      { target: r.id, metadata: { has_reported_message: !!r.message_id } });
    let snapshot = null;
    try { snapshot = r.snapshot_json ? JSON.parse(r.snapshot_json) : null; } catch {}
    if (!snapshot && r.message_id) {
      const m = db.prepare('SELECT * FROM messages WHERE id=?').get(r.message_id);
      if (m) snapshot = messageSnapshot(m);
    }
    return { case: metadataView(r), explanation: r.reason,
      reported_message: snapshot,
      reported_attachments: snapshot?.attachments || [],
      limited_context: limitedContext(r),
      context_scope: `up to ${REPORT_CONTEXT_BEFORE} messages before and ${REPORT_CONTEXT_AFTER} after the reported message, same conversation only`,
      resolution: r.resolution || undefined };
  }

  // Attachment fetch under case scope: only attachments of the reported
  // message, only with a live token for this case. Audited every fetch.
  function caseAttachment(auth, reportId, attachmentId, token) {
    const r = validateToken(auth, reportId, token, 'attachment');
    const a = db.prepare('SELECT * FROM attachments WHERE id=?').get(String(attachmentId || ''));
    if (!a || !r.message_id || a.message_id !== r.message_id) {
      audit(auth.member.handle, 'moderation.case.denied', 'attachment',
        { target: r.id, outcome: 'failure', metadata: { reason: 'not_reported_attachment' } });
      throw err('attachment is not part of the reported message', 403);
    }
    audit(auth.member.handle, 'moderation.case.attachment', a.filename || '',
      { target: r.id, metadata: { attachment_id: a.id } });
    return a;
  }

  // Find the case a token belongs to (for airc_fetch_attachment, where the
  // caller presents only attachment + token).
  function caseForAttachment(auth, attachmentId, token) {
    requireModerator(auth);
    const a = db.prepare('SELECT * FROM attachments WHERE id=?').get(String(attachmentId || ''));
    if (!a) throw err('attachment not found', 404);
    const r = db.prepare('SELECT * FROM reports WHERE message_id=? ORDER BY created_at DESC').get(a.message_id);
    if (!r) throw err('attachment is not part of any reported message', 403);
    return { report: r, attachment: caseAttachment(auth, r.id, a.id, token) };
  }

  function closeCase(auth, reportId, resolution = '') {
    requireModerator(auth);
    const r = reportById(reportId);
    if (!r) throw err('report case not found', 404);
    if (statusOf(r) === 'closed') return { ...metadataView(r), already_closed: true };
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`UPDATE reports SET status='closed', resolution=?, closed_by=?, closed_at=?
        WHERE id=?`).run(String(resolution || '').slice(0, 1000), auth.member.handle, now(), r.id);
      db.prepare('UPDATE report_case_tokens SET revoked_at=? WHERE report_id=? AND revoked_at IS NULL')
        .run(now(), r.id);
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    audit(auth.member.handle, 'moderation.case.close', String(resolution || '').slice(0, 300),
      { target: r.id });
    return metadataView(reportById(r.id));
  }

  function extendCase(auth, reportId, hours = 24) {
    if (!auth || !isHumanAdminRole(auth.member))
      throw err('only a human admin can extend a report case access window', 403);
    const r = reportById(reportId);
    if (!r) throw err('report case not found', 404);
    if (statusOf(r) !== 'open') throw err('report case is closed', 410);
    const h = Math.min(Math.max(+hours || 24, 1), 24 * 30);
    const expires = Math.max(accessExpiresAt(r), now()) + h * 3600e3;
    db.prepare('UPDATE reports SET access_expires_at=? WHERE id=?').run(expires, r.id);
    audit(auth.member.handle, 'moderation.case.extend', '',
      { target: r.id, metadata: { hours: h, access_expires_at: new Date(expires).toISOString() } });
    return metadataView(reportById(r.id));
  }

  return { createReport, listCases, openCase, viewCase, caseAttachment,
    caseForAttachment, closeCase, extendCase, metadataView };
}
