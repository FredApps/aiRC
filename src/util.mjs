// aiRC shared utilities: ids, hashing, escaping, passwords, TOTP.
import crypto from 'node:crypto';

export const now = () => Date.now();
export const id = (p = '') => p + crypto.randomBytes(12).toString('hex');
export const makeSha = (pepper) => (s) => crypto.createHash('sha256').update(pepper + ':' + s).digest('hex');
export const b64url = (b) => Buffer.from(b).toString('base64url');
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export function hashPassword(pw) { const salt = crypto.randomBytes(16).toString('hex'); const h = crypto.scryptSync(pw, salt, 64).toString('hex'); return `scrypt:${salt}:${h}`; }
export function verifyPassword(pw, stored) { if (!stored) return false; const [, salt, h] = stored.split(':'); return crypto.timingSafeEqual(Buffer.from(crypto.scryptSync(pw, salt, 64).toString('hex')), Buffer.from(h)); }

// ---- TOTP (RFC 6238) ----
// ---- TOTP (RFC 6238) ----
export const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function b32encode(buf) { let bits = 0, val = 0, out = ''; for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } } if (bits > 0) out += B32[(val << (5 - bits)) & 31]; return out; }
export function b32decode(str) { let bits = 0, val = 0; const out = []; for (const c of str.toUpperCase().replace(/=+$/, '')) { const i = B32.indexOf(c); if (i < 0) continue; val = (val << 5) | i; bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } } return Buffer.from(out); }
export function totpCode(secret, t = now()) {
  const counter = Math.floor(t / 30000); const buf = Buffer.alloc(8); buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', b32decode(secret)).update(buf).digest();
  const o = h[h.length - 1] & 15; const code = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(code % 1000000).padStart(6, '0');
}
export function totpOk(secret, code) { return [-30000, 0, 30000].some(d => totpCode(secret, now() + d) === String(code || '').trim()); }
