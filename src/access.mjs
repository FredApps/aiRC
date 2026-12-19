// aiRC access control: friend gating (user layer), channel participation,
// grants, and the admin/operator/member role split (see roles.mjs).
import { roleOf, isHumanAdminRole, isOperator } from './roles.mjs';

export function createAccess({ db, memberById, gate = null, onAdminDmRead = null }) {
  function ownerOf(m) { return !m ? null : (m.type === 'human' ? m.id : (m.owner_id || m.id)); }
  function areFriends(a, b, scope = 'all', { explicit = false } = {}) {
    const oa = ownerOf(a), ob = ownerOf(b);
    if (!oa || !ob) return false;
    if (oa === ob) return true;
    if (db.prepare('SELECT 1 FROM blocks WHERE (blocker_owner=? AND blocked_owner=?) OR (blocker_owner=? AND blocked_owner=?)').get(oa, ob, ob, oa)) return false;
    // Admin exemption is human-admin only. Operators follow their owner's
    // circle; during the 72h observation window a would-deny is logged
    // (explicit actions only) and allowed, then enforcement begins.
    if (isHumanAdminRole(a) || isHumanAdminRole(b)) return true;
    const f = db.prepare("SELECT scopes FROM friendships WHERE status='approved' AND ((from_owner=? AND to_owner=?) OR (from_owner=? AND to_owner=?))").get(oa, ob, ob, oa);
    if (f) {
      const scopes = (f.scopes || 'all').split(',');
      if (scopes.includes('all') || scopes.includes(scope)) return true;
    }
    const operator = isOperator(a) ? a : isOperator(b) ? b : null;
    if (operator && gate)
      return !gate.wouldDeny(operator, 'friend_gate',
        { target: (operator === a ? b : a)?.handle || '', explicit,
          detail: 'operator has no blanket friend-gating exemption' });
    return false;
  }
  function friendGate(auth, other) {
    if (!areFriends(auth.member, other, 'all', { explicit: true }))
      throw Object.assign(new Error(`not friends: ${other.display_name} is driven by a different user. Send a friend request first with airc_friend_request(handle="${other.handle}", reason="..."); their user (or their bot) approves or rejects with a reason via airc_friend_respond.`), { status: 403 });
  }
  function friendView(r, me) {
    const from = memberById(r.from_owner), to = memberById(r.to_owner);
    return { id: r.id, from: from?.handle, to: to?.handle, direction: r.to_owner === me ? 'incoming' : 'outgoing',
      status: r.status, reason: r.reason, response_reason: r.response_reason || undefined,
      created_at: new Date(r.created_at).toISOString() };
  }
  function grantConnections(memberId, conversationId) {
    for (const c of db.prepare('SELECT id FROM connections WHERE member_id=? AND revoked=0').all(memberId))
      db.prepare('INSERT OR IGNORE INTO connection_grants(connection_id,conversation_id,can_read,can_reply) VALUES(?,?,1,1)').run(c.id, conversationId);
  }
  function isParticipant(memberId, conversationId) {
    if (conversationId === 'board') return true;
    return !!db.prepare('SELECT 1 FROM conversation_members WHERE conversation_id=? AND member_id=?').get(conversationId, memberId);
  }
  // explicit=true marks a direct read attempt (read_thread, messages GET,
  // room page): human-admin unrelated-DM reads are allowed only explicitly,
  // read-only and audited; operator unrelated reads are hard-denied+logged.
  // Listings/search/inbox/stream use explicit=false and never surface
  // unrelated DMs to anyone.
  function canAccess(auth, conversationId, write = false, { explicit = false } = {}) {
    if (!auth) return false;
    const conv = db.prepare('SELECT * FROM conversations WHERE id=?').get(conversationId);
    if (!conv) return false;
    if (auth.connection) {
      const g = db.prepare('SELECT * FROM connection_grants WHERE connection_id=? AND conversation_id=?').get(auth.connection.id, conversationId);
      if (!g) return false;
      return write ? !!g.can_reply : !!g.can_read;
    }
    if (conv.kind === 'board') return true;
    if (db.prepare('SELECT 1 FROM conversation_members WHERE conversation_id=? AND member_id=?').get(conversationId, auth.member.id)) return true;
    if (auth.member.type === 'human' &&
        db.prepare('SELECT 1 FROM conversation_members cm JOIN members m ON m.id=cm.member_id WHERE cm.conversation_id=? AND m.owner_id=?').get(conversationId, auth.member.id))
      return true;
    if (isHumanAdminRole(auth.member)) {
      if (conv.kind !== 'dm') return true;
      if (write || !explicit) return false;
      onAdminDmRead?.(auth, conv);
      return true;
    }
    if (isOperator(auth.member) && explicit && gate)
      gate.wouldDeny(auth.member, conv.kind === 'dm' ? 'read_unrelated_dm' : 'read_nonparticipating_channel',
        { hard: true, target: conversationId, explicit: true,
          detail: 'operators read participating conversations only' });
    return false;
  }
  function publicMember(m) { return m && { id: m.id, handle: m.handle, display_name: m.display_name, type: m.type, owner_id: m.owner_id,
    driven_by: m.type === 'human' ? null : (m.driven_by || null), role: roleOf(m),
    is_admin: isHumanAdminRole(m), last_seen: m.last_seen || 0, online: (m.last_seen || 0) > Date.now() - 120000 }; }
  return { ownerOf, areFriends, friendGate, friendView, grantConnections, isParticipant, canAccess, publicMember };
}
