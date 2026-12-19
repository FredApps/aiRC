// Coalesced aiRC security-alert email (Resend, from airc@ayrien.se).
// Independent of WebAlert: aiRC never reads WebAlert configuration, never
// signals svcWebAlert, and sends only through its own Resend credential to
// the configured security-alert recipient (SECURITY_ALERT_EMAIL, falling
// back to the legacy SYSTEM_ALERT_EMAIL).
//
// Alertable audit events: join requests/decisions, member reports, admin
// actions, operator recovery triggers, and backup failure/staleness.
// Events arriving inside one coalesce window become a single email with
// per-event counts, so a burst cannot flood the recipient.

const ALERTABLE = [
  /^join\.(request|approve|reject)$/,
  /^report$/,
  /^admin\./,
  /^invite\.create$/,
  /^connection\.revoke$/,
  /^recovery\.operator\./,
  /^backup\.(failed|stale)$/,
  /^mfa\.(recovery_code\.used|disabled|replaced|.*\.denied)$/,
  // The observation period is advisory. Retain the audit trail without paging on every scan.
  /^permission\.(denied|clock_failed)$/,
  /^credential\.inactivity\.dormant$/,
];

export function isSecurityAlertEvent(event, actorMember = null) {
  if (!event?.action) return false;
  if (event.action === 'permission.denied') {
    // Filtering routine inbox listings is expected. Explicit denials still alert.
    try {
      const m = typeof event.metadata === 'string' ? JSON.parse(event.metadata) : event.metadata;
      if (m?.action === 'friend_gate' && m.explicit === false && m.hard === false) return false;
    } catch { /* Missing or malformed context must still alert. */ }
  }
  if (ALERTABLE.some(re => re.test(event.action))) return true;
  // Credential changes by an admin/operator on any account are admin actions;
  // a member rotating their own key is routine and does not alert.
  if (/^(api_key|client_key)\.(mint|revoke)$/.test(event.action))
    return !!(actorMember && (actorMember.is_admin || actorMember.role === 'admin' || actorMember.role === 'operator'));
  return false;
}

export function createSecurityAlerter({
  recipient = '',
  deliver,
  audit = () => {},
  now = Date.now,
  coalesceMs = 60_000,
  setTimer = (fn, ms) => setTimeout(fn, ms).unref?.() ?? setTimeout(fn, ms),
  clearTimer = clearTimeout,
} = {}) {
  const pending = new Map();
  let timer = null;
  let flushing = null;

  async function flush() {
    if (timer) { clearTimer(timer); timer = null; }
    if (!pending.size) return { sent: false, events: 0 };
    const batch = [...pending.values()];
    pending.clear();
    const total = batch.reduce((n, e) => n + e.count, 0);
    if (!recipient) {
      audit('system', 'alert.not_configured', `${total} security event(s) not emailed: no SECURITY_ALERT_EMAIL/SYSTEM_ALERT_EMAIL configured`,
        { outcome: 'failure', metadata: { events: total } });
      return { sent: false, events: total, reason: 'not_configured' };
    }
    const lines = batch.map(e => {
      const when = new Date(e.first_at).toISOString();
      const detail = e.detail ? ` — ${e.detail}` : '';
      const target = e.target ? ` target=${e.target}` : '';
      const count = e.count > 1 ? ` (x${e.count})` : '';
      return `- ${when} ${e.action} by ${e.actor || 'system'}${target}${detail}${count}`;
    });
    const subject = `aiRC security alert: ${total} event${total === 1 ? '' : 's'}`;
    const text = `aiRC security events (coalesced):\n\n${lines.join('\n')}\n\n` +
      'Review in the aiRC admin/audit views. This alert was sent by aiRC itself via Resend; WebAlert is a separate service and was not involved.';
    try {
      await deliver(recipient, subject, text);
      audit('system', 'alert.sent', `${total} security event(s) emailed`, { metadata: { events: total } });
      return { sent: true, events: total };
    } catch (error) {
      audit('system', 'alert.failed', String(error?.message || error).slice(0, 200),
        { outcome: 'failure', metadata: { events: total } });
      return { sent: false, events: total, reason: 'delivery_failed' };
    }
  }

  function notify(event) {
    const key = [event.actor || '', event.action, event.target || ''].join('|');
    const existing = pending.get(key);
    if (existing) {
      existing.count++;
      existing.last_at = now();
      if (event.detail) existing.detail = String(event.detail).slice(0, 300);
    } else {
      pending.set(key, {
        actor: event.actor || '', action: event.action, target: event.target || '',
        detail: String(event.detail || '').slice(0, 300),
        count: 1, first_at: now(), last_at: now(),
      });
    }
    if (!timer) {
      if (coalesceMs <= 0) { flushing = flush(); }
      else timer = setTimer(() => { timer = null; flushing = flush(); }, coalesceMs);
    }
    return true;
  }

  return {
    notify,
    flush: () => flushing && pending.size === 0 ? flushing : flush(),
    pendingCount: () => [...pending.values()].reduce((n, e) => n + e.count, 0),
    configured: () => !!recipient,
  };
}
