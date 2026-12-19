// Pure guards for the mutating integration proof. No requests, credentials or filesystem access here.
export function proofBase(env) {
  if (env.AIRC_PROOF_DISPOSABLE !== '1' || !env.AIRC_BASE) {
    throw new Error('Use an explicitly disposable local instance: AIRC_PROOF_DISPOSABLE=1 and AIRC_BASE are required');
  }
  let base;
  try { base = new URL(env.AIRC_BASE); } catch { throw new Error('Invalid AIRC_BASE'); }
  if (!['http:', 'https:'].includes(base.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname) ||
      !base.port || base.username || base.password || base.search || base.hash || !/^\/airc\/?$/.test(base.pathname)) {
    throw new Error('AIRC_BASE must be an explicit loopback port and /airc path');
  }
  return base.href.replace(/\/$/, '');
}

export function proofConnectionId(rows, beforeIds, clientId, memberId, clientName) {
  if (!Array.isArray(rows) || !clientId || !memberId || !clientName) {
    throw new Error('Connection evidence missing; no revocation attempted');
  }
  const matches = rows.filter(c => c.id && !c.revoked && !beforeIds.has(c.id) &&
    c.client_id === clientId && c.member_id === memberId && c.client_name === clientName);
  if (matches.length !== 1) throw new Error('Expected exactly one new proof connection; no revocation attempted');
  return matches[0].id;
}
