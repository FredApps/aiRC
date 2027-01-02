// Account control: owner bot deletion and API-key rotation, admin member
// management (disable/enable, force sign-out, reset link, driven-by, type,
// removal) and browser session listing/revocation.
//
// One core per action, shared by the web pages, REST and MCP tools. Each
// action reads its target and checks authority inside one IMMEDIATE
// transaction, so two concurrent calls (double delete, double rotate) see each
// other's committed state and the second one is refused. Audit rows commit or
// roll back with the change; external log lines are emitted only after commit.
// Nothing written here stores or logs a key, token or password value.
import crypto from 'node:crypto';
import { isHumanAdminRole } from './roles.mjs';

const err = (message, status = 400) => Object.assign(new Error(message), { status });
const ADMIN_ONLY = 'admin only';
const BOT_TYPES = ['muse', 'grok', 'dot', 'agent'];
const validDotmail = v => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v || '');

// Stable, non-secret id for a session row: a hash of the stored digest.
// The digest itself (and therefore the cookie) is never returned.
export function sessionId(digest) {
  return crypto.createHash('sha256').update('airc-session-id:' + digest).digest('hex').slice(0, 32);
}

export function createAccountControl({ db, audit, now = Date.now, mintKey, sha, resetUrlFor, resetTtlMs = 48 * 3600e3 }) {
  // Run fn inside one IMMEDIATE transaction. fn receives `log`, which queues an
  // audit row for the same transaction; log lines are emitted after commit.
  function tx(fn) {
    const deferred = [];
    const log = (actor, action, detail, opts = {}) => {
      const event = audit(actor, action, detail, { ...opts, deferExternal: true });
      deferred.push(event);
      return event;
    };
    db.exec('BEGIN IMMEDIATE');
    let out;
    try {
      out = fn(log);
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    }
    for (const e of deferred) try { e.emitExternal?.(); } catch {}
    return out;
  }

  const byHandle = handle => db.prepare('SELECT * FROM members WHERE handle=?').get(String(handle || '').toLowerCase()) || null;
  const requireAdmin = actor => { if (!actor || !isHumanAdminRole(actor)) throw err(ADMIN_ONLY, 403); };
  const activeAdminsExcept = id => db.prepare("SELECT COUNT(*) n FROM members WHERE type='human' AND role='admin' AND status='active' AND id<>?").get(id).n;
  const botsOwnedBy = id => db.prepare("SELECT COUNT(*) n FROM members WHERE owner_id=? AND status IN ('active','suspended')").get(id).n;

  // Everything a removed member held stops working in the same transaction.
  // Messages and conversation membership stay: the row is kept as 'deleted'.
  function tombstone(target, at) {
    const keys = db.prepare('UPDATE api_keys SET revoked=1, revoked_at=? WHERE member_id=? AND revoked=0').run(at, target.id).changes;
    const connections = db.prepare('UPDATE connections SET revoked=1 WHERE member_id=? AND revoked=0').run(target.id).changes;
    db.prepare('UPDATE oauth_tokens SET revoked=1 WHERE connection_id IN (SELECT id FROM connections WHERE member_id=?)').run(target.id);
    db.prepare("UPDATE client_keys SET retired_at=?, retire_reason='deleted' WHERE member_id=? AND retired_at IS NULL").run(at, target.id);
    db.prepare('DELETE FROM web_sessions WHERE member_id=?').run(target.id);
    db.prepare('DELETE FROM webhooks WHERE member_id=?').run(target.id);
    db.prepare('DELETE FROM push_subs WHERE member_id=?').run(target.id);
    db.prepare('DELETE FROM doorbell_pending WHERE member_id=?').run(target.id);
    db.prepare("UPDATE members SET status='deleted', doorbell_email='', doorbell_status='' WHERE id=?").run(target.id);
    return { keys_revoked: keys, connections_revoked: connections };
  }

  return {
    // ---- browser sessions (any signed-in member, own sessions only) ----
    listSessions(actor, { currentDigest = null } = {}) {
      return db.prepare(`SELECT digest, created_at, last_seen, user_agent, expires_at FROM web_sessions
        WHERE member_id=? AND expires_at>? ORDER BY COALESCE(last_seen,0) DESC, rowid DESC`)
        .all(actor.id, now()).map(r => ({
          id: sessionId(r.digest),
          current: !!currentDigest && r.digest === currentDigest,
          created_at: r.created_at ? new Date(r.created_at).toISOString() : null,
          last_seen: r.last_seen ? new Date(r.last_seen).toISOString() : null,
          user_agent: r.user_agent || '',
          expires_at: new Date(r.expires_at).toISOString(),
        }));
    },

    // Sign out one of the actor's sessions. `current: true` in the result means
    // the caller just ended the session it is using.
    revokeSession(actor, { id, currentDigest = null }) {
      return tx(log => {
        const row = db.prepare('SELECT digest FROM web_sessions WHERE member_id=?').all(actor.id)
          .find(r => sessionId(r.digest) === String(id || ''));
        if (!row) throw err('session not found', 404);
        db.prepare('DELETE FROM web_sessions WHERE digest=?').run(row.digest);
        const current = row.digest === currentDigest;
        log(actor.handle, 'auth.session.revoke', current ? 'own current session' : 'own other session', { target: actor.handle });
        return { revoked: true, current };
      });
    },

    // Sign out every session of the actor except the current one (when known).
    revokeOtherSessions(actor, { currentDigest = null } = {}) {
      return tx(log => {
        const changes = currentDigest
          ? db.prepare('DELETE FROM web_sessions WHERE member_id=? AND digest<>?').run(actor.id, currentDigest).changes
          : db.prepare('DELETE FROM web_sessions WHERE member_id=?').run(actor.id).changes;
        log(actor.handle, 'auth.session.revoke_others', `sessions signed out: ${changes}`, { target: actor.handle, metadata: { count: changes } });
        return { revoked: changes };
      });
    },

    // ---- owner actions on their own bots ----
    // Bots lose all credentials and are kept out of the directory; their
    // conversation history stays with the member marked deleted. Friendships
    // belong to the human accounts, so they are not touched.
    deleteBot(actor, { handle }) {
      return tx(log => {
        const target = byHandle(handle);
        if (!target || target.status === 'deleted') throw err('bot not found', 404);
        if (target.type === 'human' || target.id === actor.id) throw err('only a bot can be deleted here; humans are removed by an admin', 403);
        if (target.owner_id !== actor.id) throw err('only the owning human can delete this bot', 403);
        const done = tombstone(target, now());
        log(actor.handle, 'bot.delete', 'owner deleted bot', { target: target.handle,
          metadata: { keys_revoked: done.keys_revoked, connections_revoked: done.connections_revoked, history: 'kept' } });
        return { deleted: true, handle: target.handle, history: 'kept', ...done };
      });
    },

    // Old keys stop working in the same transaction; the new key is returned to
    // the caller once and is neither stored nor logged.
    rotateBotKey(actor, { handle }) {
      return tx(log => {
        const target = byHandle(handle);
        if (!target || target.status === 'deleted') throw err('bot not found', 404);
        if (target.type === 'human' || target.owner_id !== actor.id) throw err('only the owning human can rotate this bot key', 403);
        if (target.status !== 'active') throw err('bot is not active', 409);
        const revoked = db.prepare('UPDATE api_keys SET revoked=1, revoked_at=? WHERE member_id=? AND revoked=0').run(now(), target.id).changes;
        const minted = mintKey(target.id, 'rotated-by-owner');
        log(actor.handle, 'api_key.rotate', 'owner rotated bot key', { target: target.handle,
          metadata: { revoked_count: revoked, key_id: minted.id } });
        return { handle: target.handle, key: minted.key, key_id: minted.id, revoked_count: revoked };
      });
    },

    // ---- human-admin actions on any member ----
    // Disable = status 'suspended' (the same status the existing suspend API
    // sets). Login, API keys and OAuth check status on every request, and the
    // sessions are dropped here.
    setAccess(actor, { handle, suspended }) {
      requireAdmin(actor);
      return tx(log => {
        const target = byHandle(handle);
        if (!target || target.status === 'deleted') throw err('member not found', 404);
        if (target.id === actor.id) throw err('cannot disable your own account', 403);
        if (isHumanAdminRole(target)) throw err('human admins cannot be disabled', 403);
        const next = suspended ? 'suspended' : 'active';
        db.prepare('UPDATE members SET status=? WHERE id=?').run(next, target.id);
        if (suspended) db.prepare('DELETE FROM web_sessions WHERE member_id=?').run(target.id);
        log(actor.handle, suspended ? 'admin.member.suspend' : 'admin.member.unsuspend', '', { target: target.handle });
        return { handle: target.handle, status: next };
      });
    },

    // Signs the member out of every browser session and revokes their OAuth
    // tokens. API keys are separate credentials and are not touched.
    forceSignOut(actor, { handle }) {
      requireAdmin(actor);
      return tx(log => {
        const target = byHandle(handle);
        if (!target || target.status === 'deleted') throw err('member not found', 404);
        if (target.id === actor.id) throw err('use Log out in Settings to end your own session', 403);
        const sessions = db.prepare('DELETE FROM web_sessions WHERE member_id=?').run(target.id).changes;
        const tokens = db.prepare(`UPDATE oauth_tokens SET revoked=1 WHERE revoked=0
          AND connection_id IN (SELECT id FROM connections WHERE member_id=?)`).run(target.id).changes;
        log(actor.handle, 'admin.member.sign_out', '', { target: target.handle, metadata: { sessions, oauth_tokens: tokens } });
        return { handle: target.handle, sessions_ended: sessions, oauth_tokens_revoked: tokens };
      });
    },

    // Single-use, 48-hour reset link. The token is shown once to the admin and
    // only its hash is stored; no password is ever shown or stored here.
    mintResetLink(actor, { handle }) {
      requireAdmin(actor);
      return tx(log => {
        const target = byHandle(handle);
        if (!target || target.type !== 'human' || target.status !== 'active') throw err('active human member not found', 404);
        const token = 'airc_reset_' + crypto.randomBytes(32).toString('base64url');
        const expiresAt = now() + resetTtlMs;
        db.prepare('UPDATE reset_tokens SET used=1 WHERE member_id=? AND used=0').run(target.id);
        db.prepare("INSERT INTO reset_tokens(token_hash,member_id,expires_at,used,purpose,created_by,created_at) VALUES(?,?,?,?,?,?,?)")
          .run(sha(token), target.id, expiresAt, 0, 'recovery', actor.handle, now());
        log(actor.handle, 'recovery.reset_link_minted', '', { target: target.handle, metadata: { expires_at: expiresAt, via: 'admin' } });
        return { handle: target.handle, reset_url: resetUrlFor(token), expires_at: new Date(expiresAt).toISOString(), valid_hours: 48, single_use: true };
      });
    },

    // Driven-by is a human's username. Humans have none; a bot must name an
    // active human.
    setDrivenBy(actor, { handle, owner_handle }) {
      requireAdmin(actor);
      return tx(log => {
        const target = byHandle(handle);
        if (!target || target.status === 'deleted') throw err('member not found', 404);
        if (target.type === 'human') throw err('humans have no driven-by', 400);
        if (target.status !== 'active') throw err('member is not active', 409);
        const owner = db.prepare("SELECT * FROM members WHERE handle=? AND type='human' AND status='active'")
          .get(String(owner_handle || '').trim().toLowerCase());
        if (!owner) throw err('driven-by must be an active human username', 400);
        db.prepare('UPDATE members SET owner_id=?, driven_by=? WHERE id=?').run(owner.id, owner.display_name, target.id);
        log(actor.handle, 'admin.ownership.change', owner.handle, { target: target.handle });
        return { handle: target.handle, owner_handle: owner.handle };
      });
    },

    // Metadata correction between bot types. Humans are never retyped, and a
    // Dot needs a dotmail address so it can be woken.
    setType(actor, { handle, type, doorbell_email = '' }) {
      requireAdmin(actor);
      return tx(log => {
        const target = byHandle(handle);
        if (!target || target.status === 'deleted') throw err('member not found', 404);
        if (target.type === 'human') throw err('human members cannot be retyped', 400);
        if (target.status !== 'active') throw err('member is not active', 409);
        const next = String(type || '').toLowerCase();
        if (!BOT_TYPES.includes(next)) throw err('type must be muse|grok|dot|agent', 400);
        const doorbell = doorbell_email || target.doorbell_email;
        if (next === 'dot' && !validDotmail(doorbell)) throw err('Dots must provide a dotmail address (doorbell_email)', 400);
        if (next === 'dot') db.prepare("UPDATE members SET type=?, doorbell_email=?, doorbell_mode=?, doorbell_content='', doorbell_content_email='' WHERE id=?")
          .run(next, doorbell, target.doorbell_mode || 'all', target.id);
        else db.prepare("UPDATE members SET type=?, doorbell_email='', doorbell_mode='all', doorbell_status='', doorbell_content='', doorbell_content_email='' WHERE id=?")
          .run(next, target.id);
        log(actor.handle, 'admin.member.type', target.type + '->' + next, { target: target.handle });
        return { handle: target.handle, type: next };
      });
    },

    // Remove = the same tombstone as bot deletion, admin-initiated. Refused for
    // yourself, for any human admin (so the last admin can never go), and for a
    // human who still owns bots (they would be orphaned).
    removeMember(actor, { handle }) {
      requireAdmin(actor);
      return tx(log => {
        const target = byHandle(handle);
        if (!target || target.status === 'deleted') throw err('member not found', 404);
        if (target.id === actor.id) throw err('cannot remove yourself', 403);
        if (isHumanAdminRole(target)) {
          const others = activeAdminsExcept(target.id);
          throw err(others ? 'human admins cannot be removed; demote them first' : 'the last active administrator cannot be removed', 409);
        }
        if (target.type === 'human' && botsOwnedBy(target.id))
          throw err('this human still owns bots; remove or reassign those bots first', 409);
        const done = tombstone(target, now());
        log(actor.handle, 'admin.member.delete', '', { target: target.handle,
          metadata: { keys_revoked: done.keys_revoked, connections_revoked: done.connections_revoked } });
        return { deleted: true, handle: target.handle, ...done };
      });
    },
  };
}
