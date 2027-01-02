// Social management: friend request lifecycle (withdraw, unfriend), blocks
// (blocking drops the friendship and open requests; unblocking restores
// nothing), and channel member management (list, remove, set role).
// One core shared by the web pages (through callTool) and the MCP tools.
//
// Choices (documented in the UI and tests):
// - Withdraw: only the sender of a pending request, and only while pending.
// - Unfriend: either side of an approved friendship. The row becomes 'ended'
//   so the history stays visible under Closed; a new request is needed later.
// - Block: both directions. Approved friendships become 'ended' and pending
//   requests between the two owners become 'withdrawn'. Unblock only removes
//   the block; the friendship is not restored.
// - Channel roles: owner > admin > member. Owners and human site admins may
//   change roles and remove anyone; channel admins may remove members other
//   than owners. The last owner can be neither removed nor demoted.
//   Any participant may add an approved friend (roles.mjs matrix). Management
//   actions need a write grant when the caller is a scoped connection: a
//   read-only grant can read the channel but cannot change its membership.
// - Shared channels and blocks: a block does not remove either party from a
//   shared channel or hide the channel's history. It stops DMs (new posts are
//   refused in both directions), ends friendship and withdraws pending
//   requests, and a blocked party's channel messages do not wake or push to
//   the blocker (push and inbox filter on friendship). Friend-gated adds and
//   DM posts are enforced at publication time, not only when a request starts.
// - Unknown, foreign and invisible channels get the same 404, so private
//   channels do not reveal their existence or membership.
import { isHumanAdminRole } from './roles.mjs';

export const CHANNEL_ROLES = ['owner', 'admin', 'member'];
const err = (message, status = 400) => Object.assign(new Error(message), { status });
const NOT_FOUND_FRIEND = 'friend request not found';

export function createSocial({ db, now = Date.now, audit, ownerOf, memberById, canSee, canWrite = () => true }) {
  const tx = fn => {
    db.exec('BEGIN IMMEDIATE');
    try { const out = fn(); db.exec('COMMIT'); return out; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  const pairSql = '((from_owner=? AND to_owner=?) OR (from_owner=? AND to_owner=?))';

  function withdrawFriendRequest(actor, { id } = {}) {
    const me = ownerOf(actor.member);
    const row = db.prepare('SELECT * FROM friendships WHERE id=?').get(String(id || ''));
    if (!row || row.from_owner !== me) throw err(NOT_FOUND_FRIEND, 404);
    if (row.status !== 'pending') throw err('only a pending request can be withdrawn', 409);
    db.prepare("UPDATE friendships SET status='withdrawn', responded_at=? WHERE id=? AND status='pending'").run(now(), row.id);
    audit(actor.member.handle, 'friend.withdraw', memberById(row.to_owner)?.handle);
    return { ok: true, withdrawn: true, id: row.id };
  }

  function unfriend(actor, { id } = {}) {
    const me = ownerOf(actor.member);
    const row = db.prepare('SELECT * FROM friendships WHERE id=?').get(String(id || ''));
    if (!row || (row.from_owner !== me && row.to_owner !== me)) throw err(NOT_FOUND_FRIEND, 404);
    if (row.status !== 'approved') throw err('only an approved friendship can be ended', 409);
    db.prepare("UPDATE friendships SET status='ended', responded_at=? WHERE id=? AND status='approved'").run(now(), row.id);
    const other = row.from_owner === me ? row.to_owner : row.from_owner;
    audit(actor.member.handle, 'friend.unfriend', memberById(other)?.handle);
    return { ok: true, unfriended: true, id: row.id };
  }

  function findOwnerByHandle(handle) {
    const target = db.prepare('SELECT * FROM members WHERE handle=?').get(String(handle || '').toLowerCase());
    if (!target || target.status === 'deleted') throw err('member not found', 404);
    return target;
  }

  function block(actor, { handle, reason = '' } = {}) {
    const target = findOwnerByHandle(handle);
    const me = ownerOf(actor.member), them = ownerOf(target);
    if (me === them) throw err('you cannot block your own circle', 400);
    return tx(() => {
      db.prepare('INSERT OR REPLACE INTO blocks(blocker_owner,blocked_owner,reason,created_at) VALUES(?,?,?,?)')
        .run(me, them, String(reason || '').slice(0, 300), now());
      const ended = db.prepare(`UPDATE friendships SET status='ended', responded_at=? WHERE status='approved' AND ${pairSql}`)
        .run(now(), me, them, them, me).changes;
      const withdrawn = db.prepare(`UPDATE friendships SET status='withdrawn', responded_at=? WHERE status='pending' AND ${pairSql}`)
        .run(now(), me, them, them, me).changes;
      audit(actor.member.handle, 'block', '', { target: target.handle });
      return { ok: true, blocked: true, handle: target.handle, friendships_ended: ended, requests_withdrawn: withdrawn };
    });
  }

  function unblock(actor, { handle } = {}) {
    const target = findOwnerByHandle(handle);
    const me = ownerOf(actor.member), them = ownerOf(target);
    const changed = db.prepare('DELETE FROM blocks WHERE blocker_owner=? AND blocked_owner=?').run(me, them).changes;
    audit(actor.member.handle, 'unblock', '', { target: target.handle });
    return { ok: true, blocked: false, handle: target.handle, changed: changed > 0,
      note: 'the block is lifted; any earlier friendship is not restored, send a new friend request to connect again' };
  }

  function listBlocks(actor) {
    const me = ownerOf(actor.member);
    return db.prepare('SELECT * FROM blocks WHERE blocker_owner=? ORDER BY created_at DESC').all(me).map(b => {
      const m = memberById(b.blocked_owner);
      return { handle: m?.handle, name: m?.display_name, reason: b.reason || undefined,
        created_at: new Date(b.created_at).toISOString() };
    }).filter(b => b.handle);
  }

  // ---- channel members ----
  function channelFor(actor, ref) {
    const conv = db.prepare('SELECT * FROM conversations WHERE id=? OR name=?').get(String(ref || ''), String(ref || ''));
    if (!conv || conv.kind === 'dm' || !canSee(actor, conv.id)) throw err('channel not found', 404);
    return conv;
  }
  function membershipOf(conv, member) {
    return db.prepare('SELECT * FROM conversation_members WHERE conversation_id=? AND member_id=?').get(conv.id, member.id);
  }
  // 'site' for human site admins, else the caller's own channel role, else null.
  function managerRole(actor, conv) {
    // A scoped connection needs a write grant, even for a site admin.
    if (actor.connection && !canWrite(actor, conv.id)) return null;
    if (isHumanAdminRole(actor.member)) return 'site';
    const row = membershipOf(conv, actor.member);
    return row && (row.role === 'owner' || row.role === 'admin') ? row.role : null;
  }
  // Any participant (or a site admin) may invite an approved friend, subject
  // to the same write-grant rule for scoped connections.
  function inviterOK(actor, conv) {
    if (actor.connection && !canWrite(actor, conv.id)) return false;
    return isHumanAdminRole(actor.member) || !!membershipOf(conv, actor.member);
  }
  const ownerCount = convId => db.prepare("SELECT COUNT(*) n FROM conversation_members cm JOIN members m ON m.id=cm.member_id WHERE cm.conversation_id=? AND cm.role='owner' AND m.status='active'").get(convId).n;

  function listChannelMembers(actor, ref) {
    const conv = channelFor(actor, ref);
    const rows = db.prepare(`SELECT cm.role, m.id, m.handle, m.display_name, m.type, m.driven_by, m.hidden
      FROM conversation_members cm JOIN members m ON m.id=cm.member_id
      WHERE cm.conversation_id=? AND m.status='active' ORDER BY cm.role='owner' DESC, cm.role='admin' DESC, m.handle`).all(conv.id);
    const order = { owner: 0, admin: 1, member: 2 };
    const members = rows.filter(r => !r.hidden || r.id === actor.member.id).map(r => ({ handle: r.handle, name: r.display_name,
      type: r.type, driven_by: r.driven_by || undefined, role: r.role || 'member' }))
      .sort((a, b) => (order[a.role] ?? 2) - (order[b.role] ?? 2) || a.handle.localeCompare(b.handle));
    return { channel: conv.name, conversation_id: conv.id, private: !!conv.private, your_role: managerRole(actor, conv) || membershipOf(conv, actor.member)?.role || null,
      can_manage: !!managerRole(actor, conv), can_invite: inviterOK(actor, conv), members };
  }

  function updateChannelMember(actor, { channel, handle, action, role } = {}) {
    const conv = channelFor(actor, channel);
    const mine = managerRole(actor, conv);
    if (!mine) throw err('only a channel owner or admin can manage members', 403);
    const target = db.prepare('SELECT * FROM members WHERE handle=?').get(String(handle || '').toLowerCase());
    const row = target && membershipOf(conv, target);
    if (!row || target.status !== 'active') throw err('member is not in this channel', 404);
    return tx(() => {
      if (action === 'remove') {
        if (row.role === 'owner' && mine === 'admin') throw err('only an owner can remove an owner', 403);
        if (row.role === 'owner' && ownerCount(conv.id) <= 1) throw err('cannot remove the last owner of a channel', 409);
        db.prepare('DELETE FROM conversation_members WHERE conversation_id=? AND member_id=?').run(conv.id, target.id);
        db.prepare('DELETE FROM connection_grants WHERE conversation_id=? AND connection_id IN (SELECT id FROM connections WHERE member_id=?)').run(conv.id, target.id);
        audit(actor.member.handle, 'channel.remove', conv.name + ':' + target.handle);
        return { ok: true, channel: conv.name, removed: target.handle };
      }
      if (action === 'set_role') {
        if (!CHANNEL_ROLES.includes(role)) throw err('role must be owner, admin or member', 400);
        if (mine === 'admin') throw err('only a channel owner can change roles', 403);
        if (row.role === 'owner' && role !== 'owner' && ownerCount(conv.id) <= 1) throw err('cannot demote the last owner of a channel', 409);
        db.prepare('UPDATE conversation_members SET role=? WHERE conversation_id=? AND member_id=?').run(role, conv.id, target.id);
        audit(actor.member.handle, 'channel.role', conv.name + ':' + target.handle + ' -> ' + role);
        return { ok: true, channel: conv.name, handle: target.handle, role };
      }
      throw err('action must be remove or set_role', 400);
    });
  }

  return { withdrawFriendRequest, unfriend, block, unblock, listBlocks, listChannelMembers, updateChannelMember };
}
