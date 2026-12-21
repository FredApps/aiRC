import { randomBytes } from 'node:crypto';
import { knownModel } from './bridge-models.mjs';
import { id } from './util.mjs';

const TOKEN_TTL = 90 * 24 * 60 * 60 * 1000;
const REPORT_TTL = 3 * 60 * 1000;
const providers = ['codex', 'claude'];
const newToken = () => 'airc_bridge_' + randomBytes(32).toString('base64url');

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function onlyFields(value, fields) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => fields.includes(key));
}

function cleanReport(body) {
  if (!onlyFields(body, ['sessions', 'windows']) ||
      !Array.isArray(body.sessions) || body.sessions.length > 200 ||
      !Array.isArray(body.windows) || body.windows.length > 16)
    fail(400, 'Invalid bridge report');
  const sessions = body.sessions.map(s => {
    if (!onlyFields(s, ['id', 'provider', 'model', 'state']) || !providers.includes(s.provider) ||
        typeof s.id !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(s.id) ||
        (s.model != null && (typeof s.model !== 'string' || !/^[A-Za-z0-9_.:-]{1,96}$/.test(s.model))) ||
        !['working', 'idle', 'blocked', 'unknown'].includes(s.state)) fail(400, 'Invalid session');
    const { id, provider, state } = s;
    const model = knownModel(provider, s.model);
    return model ? { id, provider, state, model } : { id, provider, state };
  });
  const windows = body.windows.map(w => {
    if (!onlyFields(w, ['provider', 'minutes', 'remaining', 'resetAt']) || !providers.includes(w.provider) ||
        !Number.isInteger(w.minutes) || w.minutes < 1 || w.minutes > 525600 ||
        !Number.isFinite(w.remaining) || w.remaining < 0 || w.remaining > 100 ||
        !Number.isSafeInteger(w.resetAt) || w.resetAt < 1 || w.resetAt > 8640000000000000)
      fail(400, 'Invalid usage window');
    return { ...w };
  });
  return { sessions, windows };
}

export function createBridges({ db, sha, now }) {
  const activeOwner = db.prepare("SELECT id FROM members WHERE id=? AND type='human' AND status='active'");
  const byOwner = db.prepare(`SELECT id,label,token_hash,created_at AS createdAt,last_used_at AS lastUsedAt,
    expires_at AS expiresAt FROM bridge_tokens WHERE owner_id=? ORDER BY label`);
  const byToken = db.prepare(`SELECT b.id FROM bridge_tokens b JOIN members m ON m.id=b.owner_id
    WHERE b.token_hash=? AND b.expires_at>? AND m.type='human' AND m.status='active'`);
  const markUsed = db.prepare(`UPDATE bridge_tokens SET last_used_at=?
    WHERE token_hash=? AND expires_at>? AND EXISTS
      (SELECT 1 FROM members WHERE id=bridge_tokens.owner_id AND type='human' AND status='active')
    RETURNING id,expires_at`);

  function ownerId(member) {
    if (typeof member?.id !== 'string' || !activeOwner.get(member.id)) fail(403, 'Active human required');
    return member.id;
  }

  // Each host has at most one timer. Expire idle reports even without a reader.
  const reports = new Map();
  function clearReport(host) {
    clearTimeout(reports.get(host)?.timer);
    reports.delete(host);
  }

  function tokenHash(header) {
    const match = typeof header === 'string' && /^Bearer (airc_bridge_[A-Za-z0-9_-]{43})$/.exec(header);
    if (!match) fail(401, 'Invalid bridge token');
    return sha(match[1]);
  }

  function authorize(header) {
    const host = byToken.get(tokenHash(header), now());
    if (!host) fail(401, 'Invalid bridge token');
    return host.id;
  }

  function report(header, body) {
    // The token may have been rotated or revoked while the request body was read.
    const hash = tokenHash(header);
    const data = cleanReport(body);
    const at = now();
    const host = markUsed.get(at, hash, at);
    if (!host) fail(401, 'Invalid bridge token');
    clearReport(host.id);
    const until = Math.min(at + REPORT_TTL, host.expires_at);
    const timer = setTimeout(() => reports.delete(host.id), until - at).unref();
    reports.set(host.id, { ...data, hash, until, timer });
  }

  function snapshot(member) {
    const at = now();
    const hosts = byOwner.all(ownerId(member)).map(({ token_hash, ...host }) => {
      const live = reports.get(host.id);
      if (!live || live.until <= at || live.hash !== token_hash) {
        if (live) clearReport(host.id);
        return { ...host, online: false, sessions: [], windows: [] };
      }
      return { ...host, online: true, sessions: live.sessions.map(s => ({ ...s })),
        windows: live.windows.filter(w => w.resetAt > at).map(w => ({ ...w })) };
    });
    return { hosts };
  }

  function act(member, input) {
    const owner = ownerId(member);
    const at = now();
    if (input?.action === 'pair') {
      const label = typeof input.label === 'string' && input.label.trim();
      if (!onlyFields(input, ['action', 'label']) || !label || label.length > 48 || /\p{Cc}/u.test(label))
        fail(400, 'Use a machine name up to 48 characters');
      const host = id('bridge_');
      const token = newToken();
      const result = db.prepare(`INSERT INTO bridge_tokens(id,owner_id,label,token_hash,created_at,expires_at)
        SELECT ?,id,?,?,?,? FROM members WHERE id=? AND type='human' AND status='active'
        AND (SELECT COUNT(*) FROM bridge_tokens WHERE owner_id=members.id)<12
        ON CONFLICT(owner_id,label) DO NOTHING`).run(host, label, sha(token), at, at + TOKEN_TTL, owner);
      if (!result.changes) fail(400, 'Use a unique machine name. Maximum 12 machines.');
      return { host, token };
    }
    if (!onlyFields(input, ['action', 'host']) || typeof input.host !== 'string' ||
        !['rotate', 'revoke'].includes(input.action)) fail(400, 'Invalid bridge action');
    const host = input.host;
    const token = input.action === 'rotate' ? newToken() : null;
    const result = token
      ? db.prepare(`UPDATE bridge_tokens SET token_hash=?,created_at=?,last_used_at=NULL,expires_at=?
          WHERE id=? AND owner_id=?`).run(sha(token), at, at + TOKEN_TTL, host, owner)
      : db.prepare('DELETE FROM bridge_tokens WHERE id=? AND owner_id=?').run(host, owner);
    if (!result.changes) fail(404, 'Bridge not found');
    clearReport(host);
    return token ? { host, token } : { host };
  }

  return { snapshot, act, authorize, report };
}
