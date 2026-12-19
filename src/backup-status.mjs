// Backup heartbeat shared by the backup job (writer) and the aiRC server
// (reader/monitor). The job writes only status metadata — timestamps, the
// snapshot folder name, and a sanitized error line — into a dedicated
// directory the server may read. The server never gets read access to the
// snapshot tree itself (it contains a plaintext database copy).
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_BACKUP_STALE_MS = 36 * 3600e3; // daily 03:30 job + grace

const sanitizeError = value => String(value ?? '')
  .split(/\r?\n/)[0]
  .replace(/\b(password|token|secret|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[redacted]')
  .slice(0, 200);

function parseStatus(raw) {
  const data = JSON.parse(raw);
  if (!data || typeof data !== 'object') return null;
  const ts = v => (typeof v === 'number' && Number.isFinite(v) && v > 0) ? v : null;
  return {
    last_attempt_at: ts(data.last_attempt_at),
    last_success_at: ts(data.last_success_at),
    last_failure_at: ts(data.last_failure_at),
    snapshot: typeof data.snapshot === 'string' ? path.basename(data.snapshot).slice(0, 160) : null,
    error: data.error ? sanitizeError(data.error) : null,
  };
}

export function readBackupStatus(file, { now = Date.now(), staleMs = DEFAULT_BACKUP_STALE_MS } = {}) {
  let parsed = null;
  try { parsed = parseStatus(fs.readFileSync(file, 'utf8')); } catch {}
  if (!parsed || (!parsed.last_success_at && !parsed.last_failure_at)) {
    return { state: 'unknown', stale: false, last_success_at: null, last_attempt_at: null,
      last_failure_at: null, age_ms: null, stale_after_ms: staleMs, snapshot: null, error: null };
  }
  const age = parsed.last_success_at ? now - parsed.last_success_at : null;
  const stale = !parsed.last_success_at || age > staleMs;
  const failedSinceSuccess = parsed.last_failure_at &&
    (!parsed.last_success_at || parsed.last_failure_at > parsed.last_success_at);
  return {
    state: failedSinceSuccess ? 'failed' : stale ? 'stale' : 'ok',
    stale,
    last_success_at: parsed.last_success_at ? new Date(parsed.last_success_at).toISOString() : null,
    last_attempt_at: parsed.last_attempt_at ? new Date(parsed.last_attempt_at).toISOString() : null,
    last_failure_at: parsed.last_failure_at ? new Date(parsed.last_failure_at).toISOString() : null,
    age_ms: age,
    stale_after_ms: staleMs,
    snapshot: parsed.snapshot,
    error: failedSinceSuccess ? parsed.error : null,
  };
}

export function writeBackupStatus(file, { ok, snapshot = null, error = null, now = Date.now() } = {}) {
  let previous = null;
  try { previous = parseStatus(fs.readFileSync(file, 'utf8')); } catch {}
  const status = {
    last_attempt_at: now,
    last_success_at: ok ? now : (previous?.last_success_at ?? null),
    last_failure_at: ok ? (previous?.last_failure_at ?? null) : now,
    snapshot: ok ? (snapshot ? path.basename(String(snapshot)).slice(0, 160) : previous?.snapshot ?? null)
      : (previous?.snapshot ?? null),
    error: ok ? null : sanitizeError(error || 'backup failed'),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(status, null, 2) + '\n');
  fs.renameSync(tmp, file);
  return status;
}
