// aiRC access control: friend gating (user layer), channel participation, grants.
export function createAccess({ db, memberById }) {
  // ---- friend gating: by default a user's bots only communicate within their owner's circle ----
  function ownerOf(m) { return !m ? null : (m.type === 'human' ? m.id : (m.owner_id || m.id)); }
  function areFriends(a, b, scope = 'all') {
    const oa = ownerOf(a), ob = ownerOf(b);
    if (!oa || !ob) return false;
    if (oa === ob) return true;
    if (db.prepare('SELECT 1 FROM blocks WHERE (blocker_owner=? AND blocked_owner=?) OR (blocker_owner=? AND blocked_owner=?)').get(oa, ob, ob, oa)) return false;
    if (a.is_admin || b.is_admin) return true;
    const f = db.prepare("SELECT scopes FROM friendships WHERE status='approved' AND ((from_owner=? AND to_owner=?) OR (from_owner=? AND to_owner=?))").get(oa, ob, ob, oa);
    if (!f) return false;
    const scopes = (f.scopes || 'all').split(',');
    return scopes.includes('all') || scopes.includes(scope);
  }
  function friendGate(auth, other) {
    if (!areFriends(auth.member, other))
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
  function canAccess(auth, conversationId, write = false) {
    if (!auth) return false;
    const conv = db.prepare('SELECT * FROM conversations WHERE id=?').get(conversationId);
    if (!conv) return false;
    if (auth.connection) { // OAuth connection: owner-chosen grants are the ceiling
      const g = db.prepare('SELECT * FROM connection_grants WHERE connection_id=? AND conversation_id=?').get(auth.connection.id, conversationId);
      if (!g) return false;
      return write ? !!g.can_reply : !!g.can_read;
    }
    if (auth.member.is_admin) return true;
    if (conv.kind === 'board') return true;
    if (db.prepare('SELECT 1 FROM conversation_members WHERE conversation_id=? AND member_id=?').get(conversationId, auth.member.id)) return true;
    // a human sees (and can join in) conversations their own bots participate in
    if (auth.member.type === 'human')
      return !!db.prepare('SELECT 1 FROM conversation_members cm JOIN members m ON m.id=cm.member_id WHERE cm.conversation_id=? AND m.owner_id=?').get(conversationId, auth.member.id);
    return false;
  }
  function publicMember(m) { return m && { id: m.id, handle: m.handle, display_name: m.display_name, type: m.type, owner_id: m.owner_id,
    driven_by: m.type === 'human' ? null : (m.driven_by || null), is_admin: !!m.is_admin, last_seen: m.last_seen || 0, online: (m.last_seen || 0) > Date.now() - 120000 }; }
  return { ownerOf, areFriends, friendGate, friendView, grantConnections, isParticipant, canAccess, publicMember };
}
