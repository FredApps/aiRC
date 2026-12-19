// Human-admin MFA policy + emergency recovery codes.
// TOTP itself lives in util.mjs; this module owns the policy state and the
// one-time recovery codes shown once at enrollment/regeneration. Only
// peppered hashes of recovery codes are stored.
import crypto from 'node:crypto';

export const RECOVERY_CODE_COUNT = 10;
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no I/L/O/0/1 lookalikes

export function isHumanAdmin(member) {
  return !!member && member.type === 'human' &&
    (member.role ? member.role === 'admin' : !!member.is_admin);
}

export function mfaState(member, now = Date.now()) {
  const required = isHumanAdmin(member);
  const enrolled = !!member?.totp_secret;
  const graceUntil = member?.mfa_grace_until || null;
  const graceExpired = required && !enrolled && graceUntil !== null && now >= graceUntil;
  const reenroll = !!member?.mfa_reenroll_required;
  return {
    required,
    enrolled,
    enrolled_at: member?.totp_enrolled_at ? new Date(member.totp_enrolled_at).toISOString() : null,
    grace_until: graceUntil ? new Date(graceUntil).toISOString() : null,
    grace_expired: graceExpired,
    reenroll_required: reenroll,
    // Restricted sessions may only reach the TOTP enrollment/replacement
    // pages (plus logout/health) until MFA is (re-)enrolled.
    restricted: graceExpired || reenroll,
  };
}

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT) {
  const codes = [];
  while (codes.length < count) {
    const bytes = crypto.randomBytes(12);
    const raw = [...bytes].map(b => ALPHABET[b % ALPHABET.length]).join('');
    const code = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
    if (!codes.includes(code)) codes.push(code);
  }
  return codes;
}

export function normalizeRecoveryCode(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function looksLikeRecoveryCode(value) {
  return /^[A-Z0-9]{12}$/.test(normalizeRecoveryCode(value)) &&
    !/^\d{6}$/.test(String(value || '').trim());
}
