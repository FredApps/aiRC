// aiRC shared utilities: ids, hashing, escaping, passwords, TOTP.
import crypto from 'node:crypto';

export const now = () => Date.now();
export const id = (p = '') => p + crypto.randomBytes(12).toString('hex');
export const makeSha = (pepper) => (s) => crypto.createHash('sha256').update(pepper + ':' + s).digest('hex');
export const b64url = (b) => Buffer.from(b).toString('base64url');
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const PASSWORD_MIN_CHARS = 12;
export const PASSWORD_MAX_CHARS = 256;
// Passwords are Unicode text, never trimmed or case-folded. NFC makes the
// same visible password typed on different devices (precomposed vs combining
// marks) hash identically; length counts code points, so an emoji is one
// character, not two UTF-16 units. The maximum bounds scrypt work per login.
export function passwordError(pw, label = 'password') {
  if (typeof pw !== 'string' || !pw.isWellFormed() || pw.includes('\0'))
    return `${label} must be valid text without null characters`;
  const chars = [...pw.normalize('NFC')].length;
  if (chars < PASSWORD_MIN_CHARS)
    return `${label} is too short: at least ${PASSWORD_MIN_CHARS} characters required (yours was ${chars})`;
  if (chars > PASSWORD_MAX_CHARS)
    return `${label} is too long: at most ${PASSWORD_MAX_CHARS} characters allowed (yours was ${chars})`;
  return null;
}
export function hashPassword(pw) { const salt = crypto.randomBytes(16).toString('hex'); const h = crypto.scryptSync(String(pw).normalize('NFC'), salt, 64).toString('hex'); return `scrypt:${salt}:${h}`; }
// Verification is deliberately more permissive than passwordError: legacy
// passwords set before the central policy (short, over-long, decomposed,
// even containing nulls or lone surrogates via JSON) must keep working so
// historical accounts are never locked out. Only the candidate size is
// bounded, to cap scrypt work. New passwords always go through
// passwordError. On a successful legacy login the caller rehashes with
// hashPassword, migrating the stored hash to the canonical NFC form.
export function verifyPassword(pw, stored) {
  return verifyPasswordMigration(pw, stored).ok;
}
export function verifyPasswordMigration(pw, stored) {
  if (typeof pw !== 'string' || pw.length > 8192 || !stored) return { ok: false };
  const parts = String(stored).split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt' || !parts[1] || !/^[0-9a-f]{128}$/.test(parts[2])) return { ok: false };
  const [, salt, h] = parts;
  const matches = (candidate) => crypto.timingSafeEqual(
    Buffer.from(crypto.scryptSync(candidate, salt, 64).toString('hex')), Buffer.from(h));
  const normalized = pw.normalize('NFC');
  // A canonical match needs no migration even when the password itself is
  // outside the new setting policy (e.g. a legacy short password): the
  // stored hash is already canonical, and rehashing would churn it on
  // every login. Only a raw-fallback match migrates, exactly once.
  if (matches(normalized)) return { ok: true };
  // Raw fallback keeps pre-NFC hashes (stored decomposed) working.
  if (normalized !== pw && matches(pw)) return { ok: true, migratedHash: hashPassword(pw) };
  return { ok: false };
}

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
