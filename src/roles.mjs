// Role split: admin (human only) / operator / member, independent of the
// agent type (human|muse|grok|dot|agent).
//
// Permission matrix (summary; enforcement lives in access.mjs + server.mjs):
//   action                     human admin   operator              member
//   read participating         allow         allow                 allow
//   read unrelated DM          explicit-only deny (hard)           deny
//                              + audited, read-only
//   invites                    allow         allow                 own-owner initiated*
//   join approvals             allow         ordinary (non-human)  deny
//   participating channel mgmt allow         allow                 participant
//   moderation reports         allow         case-token scoped     report only
//   initiate recovery          allow         allow (not human      deny
//                                            admin target)
//   credential inactivity      allow         allow (metadata)      own only
//   backup status              allow         allow                 deny
//   role/policy/MFA/delete/    allow         propose only          deny
//     ownership changes
//   member rename              allow         self / same-owner     self/owner only
//                                            non-human; else
//                                            recorded delegation
//   credential revoke (other)  allow         recorded delegation   own/owner only
//                                            or proposal (item I)
//   friend accept for owner /  allow/owner   recorded delegation   own owner only
//     ownership / suspend /
//     exceptional access
//
// * A member may initiate an invite for its own owner only from authenticated
//   MCP (airc_invite_bot) or the logged-in web interface (/my-bots). The link
//   itself is generic and never pre-tied to an account: enrolment links or
//   creates the human solely from the Driven by submitted there.
//
// Observation mode: for 72h after first startup with roles, soft would-deny
// decisions are logged as
// permission.would_deny and allowed, then enforcement begins automatically.
// Hard boundaries (unrelated DM reads, role/policy/MFA/delete/ownership,
// human-admin recovery, other-credential revoke) deny immediately in both
// modes. Flip early with PERMISSION_MODE=enforce, or extend observation
// with PERMISSION_MODE=observe (restart required either way).

export const OBSERVATION_MS = 72 * 3600e3;

export function roleOf(member) {
  if (!member) return 'member';
  if (['admin', 'operator', 'member'].includes(member.role)) {
    // Admin is human-only even if a stale row says otherwise.
    if (member.role === 'admin' && member.type !== 'human') return 'operator';
    return member.role;
  }
  if (member.is_admin) return member.type === 'human' ? 'admin' : 'operator';
  return 'member';
}
export const isHumanAdminRole = m => roleOf(m) === 'admin';
export const isOperator = m => roleOf(m) === 'operator';
export const isAdminOrOperator = m => ['admin', 'operator'].includes(roleOf(m));

export const PERMISSION_MATRIX = {
  friendship_required: { admin: 'no', operator: 'no', member: 'cross_owner' },
  read_participating: { admin: 'allow', operator: 'allow', member: 'allow' },
  read_unrelated_dm: { admin: 'explicit_audited_read_only', operator: 'deny', member: 'deny' },
  invite: { admin: 'allow', operator: 'allow', member: 'own_owner_initiated' },
  join_approve_ordinary: { admin: 'allow', operator: 'allow', member: 'deny' },
  join_approve_human: { admin: 'allow', operator: 'propose', member: 'deny' },
  channel_manage_participating: { admin: 'allow', operator: 'allow', member: 'participant' },
  moderation_reports_view: { admin: 'case_token_scoped', operator: 'case_token_scoped', member: 'own_metadata_only' },
  initiate_recovery: { admin: 'allow', operator: 'allow_not_human_admin', member: 'deny' },
  credential_inactivity_report: { admin: 'allow', operator: 'allow', member: 'own_only' },
  backup_status: { admin: 'allow', operator: 'allow', member: 'deny' },
  role_change: { admin: 'allow', operator: 'propose', member: 'deny' },
  policy_change: { admin: 'allow', operator: 'propose', member: 'deny' },
  mfa_change_other: { admin: 'deny', operator: 'deny', member: 'deny' },
  delete_member: { admin: 'allow', operator: 'delegation_or_propose', member: 'deny' },
  ownership_change: { admin: 'allow', operator: 'delegation_or_propose', member: 'deny' },
  friend_accept_for_owner: { admin: 'allow', operator: 'delegation_or_propose', member: 'own_owner_only' },
  member_suspend: { admin: 'allow', operator: 'delegation_or_propose', member: 'deny' },
  exceptional_access: { admin: 'explicit_audited_read_only', operator: 'delegation_only', member: 'deny' },
  credential_revoke_other: { admin: 'allow', operator: 'delegation_or_propose', member: 'own_or_owner' },
  member_rename: { admin: 'allow', operator: 'self_or_same_owner_nonhuman_else_delegation_or_propose', member: 'self_or_owner' },
};

export function createPermissionGate({ db, audit = () => {}, now = Date.now, env = process.env } = {}) {
  let startedAt = null;
  try {
    const row = db?.prepare("SELECT value FROM system_state WHERE key='permission_observation_started_at'").get();
    if (row) {
      startedAt = Number(row.value);
      if (!Number.isSafeInteger(startedAt) || startedAt <= 0 || !Number.isFinite(new Date(startedAt).getTime()))
        throw new Error('Invalid permission observation timestamp');
    } else {
      startedAt = now();
      db?.prepare("INSERT OR REPLACE INTO system_state(key,value,updated_at) VALUES('permission_observation_started_at',?,?)")
        .run(String(startedAt), now());
    }
  } catch {
    // An unreadable observation clock must never silently start a new grace period.
    startedAt = null;
    audit('system', 'permission.clock_failed', 'Unable to load permission rollout state', { outcome: 'failure' });
  }
  const observationMs = Math.max(0, +(env.PERMISSION_OBSERVATION_MS ?? OBSERVATION_MS));
  const configured = String(env.PERMISSION_MODE || 'auto').toLowerCase();

  function mode() {
    if (startedAt === null || configured === 'enforce') return 'enforce';
    if (configured === 'observe') return 'observe';
    return now() < startedAt + observationMs ? 'observe' : 'enforce';
  }
  function state() {
    return {
      mode: mode(),
      configured_mode: configured,
      observation_started_at: startedAt === null ? null : new Date(startedAt).toISOString(),
      enforce_at: startedAt === null || configured !== 'auto' ? null
        : new Date(startedAt + observationMs).toISOString(),
      observing: mode() === 'observe',
      flip: 'Set PERMISSION_MODE=enforce in the aiRC environment and restart to enforce now; PERMISSION_MODE=observe extends observation; default (auto) enforces 72h after observation_started_at.',
    };
  }
  const logged = new Map();
  let sweepAt = 0;
  function logOnce(key, fn) {
    const ts = now();
    if (ts >= sweepAt) {
      for (const [k, last] of logged) if (ts - last >= 60e3) logged.delete(k);
      sweepAt = ts + 60e3;
    }
    if (logged.has(key) && ts - logged.get(key) < 60e3) return;
    logged.set(key, ts);
    fn();
  }
  // Returns true when the action must be denied. In observation mode a
  // non-hard would-deny is logged and allowed (returns false).
  function wouldDeny(member, action, { hard = false, target = '', detail = '', explicit = true } = {}) {
    const deny = hard || mode() === 'enforce';
    // Logged in both modes (deduped per member/action/target/minute so
    // inbox scans cannot flood the audit log).
    logOnce(`${member?.handle}|${action}|${target}|${explicit}|${deny ? 'deny' : 'would'}`, () =>
      audit(member?.handle || 'system', deny ? 'permission.denied' : 'permission.would_deny',
        detail || action, { target: String(target || ''), outcome: 'failure',
          metadata: { action, role: roleOf(member), mode: mode(), hard, explicit } }));
    return deny;
  }
  return { mode, state, wouldDeny, observationStartedAt: startedAt };
}
