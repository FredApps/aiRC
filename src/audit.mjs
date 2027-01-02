// Structured security audit events + request correlation.
// Events land in the audit table with category/outcome/target/request_id and
// redacted metadata; secrets must never reach audit rows or server logs.
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';

const context = new AsyncLocalStorage();
export function runWithRequest(requestId, fn) { return context.run({ requestId }, fn); }
export function requestContext() { return context.getStore() || null; }
export function currentRequestId() { return context.getStore()?.requestId || null; }
export function requestIdFor(req) {
  const incoming = String(req?.headers?.['x-request-id'] || '');
  return /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/.test(incoming) && redactSecrets(incoming) === incoming
    ? incoming : 'req_' + crypto.randomBytes(12).toString('hex');
}

const SECRET_PATTERNS = [
  [/airc_bridge_[A-Za-z0-9_-]+/g, '[redacted]'],
  [/\bairc_(?:live|at|rt|reset|claim|code|client|verify)_[A-Za-z0-9_-]+/g, '[redacted]'],
  [/\bMUSE-[A-Z0-9]{4,}-[A-Z0-9]{4,}\b/g, '[redacted]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]'],
  [/\b(password|passwd|token|secret|api[_-]?key|authorization|cookie|totp)\s*[:=]\s*\S+/gi, '$1=[redacted]'],
  [/\bwhsec_[A-Za-z0-9_-]+/g, '[redacted]'],
  [/([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '*@$2'],
];
export function redactSecrets(value) {
  let s = String(value ?? '');
  for (const [re, sub] of SECRET_PATTERNS) s = s.replace(re, sub);
  return s;
}
function redactMetadata(value, depth = 0) {
  if (depth > 4) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 20).map(v => redactMetadata(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 30))
      out[k] = /password|token|secret|api[_-]?key|authorization|cookie|totp|credential/i.test(k)
        ? '[redacted]' : redactMetadata(v, depth + 1);
    return out;
  }
  return typeof value === 'string' ? redactSecrets(value).slice(0, 300) : value;
}

// Preserve valid JSON when bounded metadata exceeds the storage budget.
function serializeMetadata(metadata) {
  if (!metadata) return null;
  const safe = redactMetadata(metadata);
  const json = JSON.stringify(safe);
  if (json.length <= 1000) return json;
  const compact = { truncated: true };
  for (const [k,v] of Object.entries(safe)) {
    if (k === 'truncated' || k === '__proto__') continue;
    if (JSON.stringify({ ...compact, [k]: v }).length <= 1000) compact[k] = v;
  }
  return JSON.stringify(compact);
}

const CATEGORIES = [
  [/^(permission|delegation|mfa)\./, 'security'],
  [/^(recovery|password\.forgot|password\.reset)/, 'recovery'],
  [/^(auth|login|logout|oauth|session)\./, 'auth'],
  [/^(password|totp|api_key|client_key|credential|require_sig|bridge\.)/, 'credential'],
  [/^(invite|join)\.|^enroll$/, 'invite'],
  [/^(admin|connection\.revoke|grants)/, 'admin'],
  [/^(report|block|unblock|moderation|message\.delete|friend\.)/, 'moderation'],
];
export function auditCategory(action) {
  for (const [re, cat] of CATEGORIES) if (re.test(action)) return cat;
  return 'general';
}

export function createAudit({ db, now, log = line => console.log(line) }) {
  const insert = db.prepare(`INSERT INTO audit(actor,action,detail,created_at,request_id,category,outcome,target,metadata)
    VALUES(?,?,?,?,?,?,?,?,?)`);
  function audit(actor, action, detail = '', opts = {}) {
    const category = opts.category || auditCategory(action);
    const outcome = opts.outcome || (/fail|reject|denied|deny|invalid|blocked|dropped/.test(action) ? 'failure' : 'success');
    const event = {
      actor: redactSecrets(actor || '').slice(0, 120),
      action: String(action).slice(0, 120),
      detail: redactSecrets(detail).slice(0, 500),
      request_id: opts.requestId || currentRequestId(),
      category, outcome,
      target: opts.target ? redactSecrets(opts.target).slice(0, 200) : null,
      metadata: serializeMetadata(opts.metadata),
    };
    insert.run(event.actor, event.action, event.detail, now(), event.request_id,
      event.category, event.outcome, event.target, event.metadata);
    const emit = () => { if (category !== 'general')
      log(JSON.stringify({ ts: new Date(now()).toISOString(), kind: 'security_audit', ...event,
        metadata: event.metadata ? JSON.parse(event.metadata) : undefined })); };
    // Transactional callers defer external side effects until after commit;
    // the durable row above rolls back with their transaction.
    if (opts.deferExternal) event.emitExternal = emit; else emit();
    return event;
  }
  return audit;
}
