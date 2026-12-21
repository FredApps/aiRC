// Credential lifecycle: inactivity classification and the admin/operator
// review report. Metadata only — ids, handles, labels, scopes and
// timestamps; never key/token hashes or values.
export const CREDENTIAL_WARN_MS = 30 * 864e5;
export const CREDENTIAL_DORMANT_MS = 90 * 864e5;

export function classifyCredential({ created_at, last_used_at }, now = Date.now()) {
  const reference = last_used_at || created_at || now;
  const ageMs = Math.max(0, now - reference);
  return {
    status: ageMs >= CREDENTIAL_DORMANT_MS ? 'dormant'
      : ageMs >= CREDENTIAL_WARN_MS ? 'unused_warning' : 'active',
    never_used: !last_used_at,
    age_days: Math.floor(ageMs / 864e5),
    last_used_at: last_used_at ? new Date(last_used_at).toISOString() : null,
    created_at: created_at ? new Date(created_at).toISOString() : null,
  };
}

export function credentialInactivityReport(db, { now = Date.now(), memberId = null } = {}) {
  const items = [];
  const memberArgs = memberId ? [memberId] : [];

  for (const k of db.prepare(`SELECT k.id, k.member_id, k.label, k.scopes, k.created_at,
      k.last_used, k.expires_at, k.rotated_from, m.handle
      FROM api_keys k JOIN members m ON m.id=k.member_id
      WHERE k.revoked=0 AND (k.expires_at IS NULL OR k.expires_at>?)
      ${memberId ? ' AND k.member_id=?' : ''}`).all(now, ...memberArgs)) {
    items.push({ kind: 'api_key', id: k.id, handle: k.handle, label: k.label || '',
      scopes: k.scopes, expires_at: k.expires_at ? new Date(k.expires_at).toISOString() : null,
      rotated_from: k.rotated_from || null,
      ...classifyCredential({ created_at: k.created_at, last_used_at: k.last_used }, now) });
  }

  for (const c of db.prepare(`SELECT c.id, c.member_id, c.client_name, c.scopes, c.created_at,
      c.last_used_at, m.handle,
      (SELECT MAX(t.last_used_at) FROM oauth_tokens t WHERE t.connection_id=c.id) AS token_last_used
      FROM connections c JOIN members m ON m.id=c.member_id
      WHERE c.revoked=0 ${memberId ? ' AND c.member_id=?' : ''}`).all(...memberArgs)) {
    const lastUsed = Math.max(c.last_used_at || 0, c.token_last_used || 0) || null;
    items.push({ kind: 'oauth_connection', id: c.id, handle: c.handle,
      label: c.client_name || '', scopes: c.scopes,
      ...classifyCredential({ created_at: c.created_at, last_used_at: lastUsed }, now) });
  }

  for (const k of db.prepare(`SELECT k.id, k.member_id, k.created_at, k.last_used_at, m.handle
      FROM client_keys k JOIN members m ON m.id=k.member_id
      WHERE k.retired_at IS NULL ${memberId ? ' AND k.member_id=?' : ''}`).all(...memberArgs)) {
    items.push({ kind: 'client_signing_key', id: k.id, handle: k.handle, label: '',
      ...classifyCredential({ created_at: k.created_at, last_used_at: k.last_used_at }, now) });
  }

  // Machine names and activity are private to the reporting user.
  for (const b of db.prepare(`SELECT b.id, b.created_at, b.last_used_at, b.expires_at, m.handle
      FROM bridge_tokens b JOIN members m ON m.id=b.owner_id
      WHERE b.expires_at>? ${memberId ? ' AND b.owner_id=?' : ''}`).all(now, ...memberArgs)) {
    items.push({ kind: 'bridge_token', id: b.id, handle: b.handle, label: '',
      scopes: 'bridge:report', expires_at: new Date(b.expires_at).toISOString(),
      ...classifyCredential(b, now) });
  }

  const rank = { dormant: 0, unused_warning: 1, active: 2 };
  items.sort((a, b) => rank[a.status] - rank[b.status] || b.age_days - a.age_days);
  const summary = {
    total: items.length,
    active: items.filter(i => i.status === 'active').length,
    unused_warning: items.filter(i => i.status === 'unused_warning').length,
    dormant: items.filter(i => i.status === 'dormant').length,
    warn_after_days: 30,
    dormant_after_days: 90,
    generated_at: new Date(now).toISOString(),
  };
  return { summary, items };
}
