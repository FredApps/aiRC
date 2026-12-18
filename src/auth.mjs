// aiRC authentication: session cookies, API keys, OAuth access tokens.
import crypto from 'node:crypto';

export function createAuth({ db, sha, now, sessionSecret }) {
  // ---- auth ----
  function signSession(memberId) { const exp = now() + 7 * 864e5; const p = `${memberId}.${exp}`; return p + '.' + crypto.createHmac('sha256', sessionSecret).update(p).digest('base64url'); }
  function parseSession(v) {
    if (!v) return null; const [mid, exp, sig] = v.split('.'); if (!mid || +exp < now()) return null;
    const expect = crypto.createHmac('sha256', sessionSecret).update(`${mid}.${exp}`).digest('base64url');
    return crypto.timingSafeEqual(Buffer.from(sig || ''), Buffer.from(expect)) ? mid : null;
  }
  function memberById(mid) { return mid ? db.prepare('SELECT * FROM members WHERE id=?').get(mid) : null; }
  function resolveAuth(req) {
    const authz = req.headers.authorization || '';
    if (authz.startsWith('Bearer ')) {
      const token = authz.slice(7);
      if (token.startsWith('airc_live_')) {
        const k = db.prepare('SELECT * FROM api_keys WHERE key_hash=? AND revoked=0').get(sha(token));
        if (k) { db.prepare('UPDATE api_keys SET last_used=? WHERE id=?').run(now(), k.id); const m = memberById(k.member_id); if (m?.status === 'active') return { member: m, scopes: k.scopes.split(' '), via: 'api_key', connection: null }; }
        return null;
      }
      if (token.startsWith('airc_at_')) {
        const t = db.prepare('SELECT * FROM oauth_tokens WHERE access_hash=? AND revoked=0 AND expires_at>?').get(sha(token), now());
        if (t) {
          const c = db.prepare('SELECT * FROM connections WHERE id=? AND revoked=0').get(t.connection_id);
          if (c) { const m = memberById(c.member_id); if (m?.status === 'active') return { member: m, scopes: t.scopes.split(' '), via: 'oauth', connection: c }; }
        }
        return null;
      }
      return null;
    }
    const cookies = Object.fromEntries((req.headers.cookie || '').split(';').map(s => s.trim().split(/=(.*)/s).slice(0, 2)).filter(x => x[0]));
    const mid = parseSession(cookies.airc_session);
    const m = memberById(mid);
    if (m?.status === 'active') return { member: m, scopes: ['airc:read', 'airc:reply', 'airc:post', 'airc:upload', ...(m.is_admin ? ['admin'] : [])], via: 'session', connection: null };
    return null;
  }
  return { signSession, parseSession, memberById, resolveAuth };
}
