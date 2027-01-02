// aiRC authentication: session cookies, API keys, OAuth access tokens.
import crypto from 'node:crypto';
import { roleOf } from './roles.mjs';

export function createAuth({ db, sha, now, sessionSecret }) {
  const digest = token => crypto.createHmac('sha256', sessionSecret).update(token).digest('hex');
  // The user agent is stored only as a clipped, control-character-free label for the session list.
  const clipUserAgent = value => String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200);
  function signSession(memberId, { mfaRecovery = false, userAgent = '' } = {}) {
    const token = crypto.randomBytes(32).toString('base64url');
    const issued = now();
    db.prepare('DELETE FROM web_sessions WHERE expires_at<=?').run(issued);
    db.prepare('INSERT INTO web_sessions(digest,member_id,expires_at,mfa_recovery,created_at,last_seen,user_agent) VALUES(?,?,?,?,?,?,?)')
      .run(digest(token), memberId, issued + 7 * 864e5, mfaRecovery ? 1 : 0, issued, issued, clipUserAgent(userAgent));
    return token;
  }
  function sessionKey(req) {
    const cookies = Object.fromEntries((req.headers.cookie || '').split(';').map(s => s.trim().split(/=(.*)/s).slice(0, 2)).filter(x => x[0]));
    return /^[A-Za-z0-9_-]{43}$/.test(cookies.airc_session || '') ? digest(cookies.airc_session) : null;
  }
  // Digest of this request's browser session (null when there is no session cookie).
  function currentSessionDigest(req) { return sessionKey(req); }
  function revokeSession(req) {
    const key = sessionKey(req);
    if (key) db.prepare('DELETE FROM web_sessions WHERE digest=?').run(key);
  }
  function memberById(mid) { return mid ? db.prepare('SELECT * FROM members WHERE id=?').get(mid) : null; }
  function resolveAuth(req) {
    const authz = req.headers.authorization || '';
    if (authz.startsWith('Bearer ')) {
      const token = authz.slice(7);
      if (token.startsWith('airc_live_')) {
        const k = db.prepare('SELECT * FROM api_keys WHERE key_hash=? AND revoked=0 AND (expires_at IS NULL OR expires_at>?)').get(sha(token), now());
        if (k) {
          if (!k.last_used || now() - k.last_used > 60e3)
            db.prepare('UPDATE api_keys SET last_used=? WHERE id=?').run(now(), k.id);
          const m = memberById(k.member_id);
          if (m?.status === 'active') return { member: m, scopes: k.scopes.split(' '), via: 'api_key', connection: null, credentialId: k.id };
        }
        return null;
      }
      if (token.startsWith('airc_at_')) {
        const t = db.prepare('SELECT * FROM oauth_tokens WHERE access_hash=? AND revoked=0 AND expires_at>?').get(sha(token), now());
        if (t) {
          const c = db.prepare('SELECT * FROM connections WHERE id=? AND revoked=0').get(t.connection_id);
          if (c) {
            if (!t.last_used_at || now() - t.last_used_at > 60e3) {
              db.prepare('UPDATE oauth_tokens SET last_used_at=? WHERE id=?').run(now(), t.id);
              db.prepare('UPDATE connections SET last_used_at=? WHERE id=?').run(now(), c.id);
            }
            const m = memberById(c.member_id);
            // The connection must still belong to the member's current owner (or be
            // the member's own connection). A transfer that left a live connection
            // behind therefore stops working at once, not at the next revocation.
            const ownerMatches = !!m && (c.owner_id === m.id || (!!m.owner_id && c.owner_id === m.owner_id));
            if (m?.status === 'active' && ownerMatches) return { member: m, scopes: t.scopes.split(' '), via: 'oauth', connection: c, credentialId: t.id };
          }
        }
        return null;
      }
      return null;
    }
    const key = sessionKey(req);
    const sess = key && db.prepare('SELECT member_id, mfa_recovery, last_seen FROM web_sessions WHERE digest=? AND expires_at>?').get(key, now());
    if (sess && now() - (sess.last_seen || 0) > 5 * 60e3)
      db.prepare('UPDATE web_sessions SET last_seen=? WHERE digest=?').run(now(), key);
    const m = memberById(sess?.member_id);
    if (m?.status === 'active') return { member: m, scopes: ['airc:read', 'airc:reply', 'airc:post', 'airc:upload', ...(roleOf(m) === 'admin' ? ['admin'] : roleOf(m) === 'operator' ? ['operator'] : [])], via: 'session', connection: null, mfaRecovery: !!sess.mfa_recovery };
    return null;
  }
  return { signSession, revokeSession, currentSessionDigest, memberById, resolveAuth };
}
