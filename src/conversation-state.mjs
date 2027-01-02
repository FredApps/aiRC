// Per-member conversation state: close/reopen, archive/unarchive, mute and
// snooze, pin, unread counts and mark read. One core shared by the web pages
// (REST) and the MCP tools.
//
// Every write touches only the caller's own row in member_conversation_state,
// so one member's close, archive, mute or pin never changes another member's
// view. Unknown and foreign conversations get the same 404 so the response
// does not reveal whether a private conversation exists.
//
// Choices (documented in the UI and tests):
// - Closed: hidden from the open list; history and search unaffected. A new
//   message in a closed conversation reopens it for every member whose row is
//   closed.
// - Archived: leaves the open list and the closed list; stays searchable. A
//   new message does NOT unarchive it. Its own unread count is still reported
//   (Archived list), but it is left out of unread_total, as are muted rooms.
//   Archived rooms do not wake, doorbell, push or webhook their member, the
//   same as muted ones; unarchiving restores wakes for messages sent after it.
// - Muted/snoozed: the conversation does not wake, doorbell, push or webhook
//   its member. The inbox and the conversation still show messages. The room's
//   own unread count is still reported; it is left out of unread_total.
//   A snooze ends by itself when its time passes.
// - Pins: pinned conversations come first, by pin time; two pins in the same
//   millisecond are ordered by conversation id, so the order is deterministic.
// - Unread: messages from others that the inbox would return, after the
//   member's global read cursor and this conversation's read point.
//   unread_total sums conversations that are neither archived nor muted.
import { MUTE_FOREVER, muteActive, mayWake } from './wake-state.mjs';

export const CONVERSATION_VIEWS = ['open', 'closed', 'archived', 'all'];
export const STATE_ACTIONS = ['close', 'reopen', 'archive', 'unarchive', 'mute', 'unmute', 'snooze', 'pin', 'unpin', 'mark_read', 'mark_all_read'];
export const SNOOZE_MIN_MINUTES = 1;
export const SNOOZE_MAX_MINUTES = 7 * 24 * 60;

const err = (message, status = 400) => Object.assign(new Error(message), { status });
const NOT_FOUND = 'conversation not found';

// column written by each single-conversation action (whitelist: never interpolated from input)
const WRITES = {
  close: ['closed', () => 1], reopen: ['closed', () => 0],
  archive: ['archived', () => 1], unarchive: ['archived', () => 0],
  mute: ['mute_until', () => MUTE_FOREVER], unmute: ['mute_until', () => 0],
  snooze: ['mute_until', (at, minutes) => at + minutes * 60000],
  pin: ['pinned_at', at => at], unpin: ['pinned_at', () => 0],
  mark_read: ['read_through', (at, minutes, maxId) => maxId],
};

export function createConversationState({ db, now = Date.now, canAccess, isParticipant, areFriends, memberById }) {
  const blank = { closed: 0, archived: 0, mute_until: 0, pinned_at: 0, read_through: 0 };
  const rowFor = (memberId, cid) =>
    db.prepare('SELECT closed,archived,mute_until,pinned_at,read_through FROM member_conversation_state WHERE member_id=? AND conversation_id=?').get(memberId, cid) || blank;
  const maxIdIn = cid => db.prepare('SELECT COALESCE(MAX(id),0) id FROM messages WHERE conversation_id=?').get(cid).id;

  // Counts the same messages airc_inbox would return: incoming, not deleted,
  // above the member's read points, from senders the member may hear from.
  function unreadCount(member, cid) {
    if (!isParticipant(member.id, cid)) return 0;
    const from = Math.max(Number(member.read_cursor) || 0, rowFor(member.id, cid).read_through);
    const groups = db.prepare('SELECT sender_id, COUNT(*) n FROM messages WHERE conversation_id=? AND id>? AND sender_id<>? AND deleted=0 GROUP BY sender_id')
      .all(cid, from, member.id);
    let total = 0;
    for (const g of groups) if (areFriends(member, memberById(g.sender_id))) total += g.n;
    return total;
  }

  function stateOf(member, cid, at, row = rowFor(member.id, cid)) {
    const muted = muteActive(row.mute_until, at);
    return {
      closed: !!row.closed, archived: !!row.archived,
      muted, muted_until: muted && row.mute_until < MUTE_FOREVER ? new Date(row.mute_until).toISOString() : null,
      muted_indefinitely: muted && row.mute_until >= MUTE_FOREVER,
      pinned: row.pinned_at > 0, unread: unreadCount(member, cid),
    };
  }

  // Expired snoozes end here, so a later read reports them as unmuted.
  function expireSnoozes(memberId, at) {
    db.prepare('UPDATE member_conversation_state SET mute_until=0 WHERE member_id=? AND mute_until>0 AND mute_until<=?').run(memberId, at);
  }

  // Conversations the caller may see, with their state. Pinned first (by pin
  // time, then id, so the order does not shift when messages arrive); the rest
  // keep the order they always had (creation time).
  function list(auth, view = 'all') {
    if (!CONVERSATION_VIEWS.includes(view)) throw err('view must be open, closed, archived or all');
    const at = now();
    const member = memberById(auth.member.id);
    expireSnoozes(member.id, at);
    const convs = db.prepare('SELECT * FROM conversations ORDER BY created_at').all().filter(c => canAccess(auth, c.id));
    const rows = convs.map((conv, index) => {
      const row = rowFor(member.id, conv.id);
      return { conv, index, row, state: stateOf(member, conv.id, at, row) };
    });
    const inView = r => view === 'all' ? true
      : view === 'archived' ? r.state.archived
        : view === 'closed' ? (r.state.closed && !r.state.archived)
          : (!r.state.closed && !r.state.archived);
    const pinOrder = (a, b) => (a.row.pinned_at - b.row.pinned_at) || (a.conv.id < b.conv.id ? -1 : a.conv.id > b.conv.id ? 1 : 0);
    const pinned = rows.filter(r => r.state.pinned).sort(pinOrder);
    const rest = rows.filter(r => !r.state.pinned).sort((a, b) => a.index - b.index);
    const ordered = [...pinned, ...rest].filter(inView);
    const unreadTotal = rows.reduce((n, r) => n + (r.state.archived || r.state.muted ? 0 : r.state.unread), 0);
    return { conversations: ordered.map(r => ({ conv: r.conv, state: r.state })), unread_total: unreadTotal };
  }

  // Single conversation: caller must be able to see it, else the same 404 as a missing id.
  function conversationFor(auth, cid) {
    const conv = typeof cid === 'string' && cid ? db.prepare('SELECT * FROM conversations WHERE id=?').get(cid) : null;
    if (!conv || !canAccess(auth, conv.id)) throw err(NOT_FOUND, 404);
    return conv;
  }

  // Apply one action to the caller's own row and return that conversation's state.
  function apply(auth, cid, action, args = {}) {
    if (!STATE_ACTIONS.includes(action)) throw err('action must be one of ' + STATE_ACTIONS.join(', '));
    if (action === 'mark_all_read') return markAllRead(auth);
    const conv = conversationFor(auth, cid);
    let minutes = 0;
    if (action === 'snooze') {
      minutes = Number(args.minutes);
      if (!Number.isInteger(minutes) || minutes < SNOOZE_MIN_MINUTES || minutes > SNOOZE_MAX_MINUTES)
        throw err(`minutes must be a whole number from ${SNOOZE_MIN_MINUTES} to ${SNOOZE_MAX_MINUTES}`);
    }
    const at = now();
    const [col, valueFor] = WRITES[action];
    const value = valueFor(at, minutes, maxIdIn(conv.id));
    // Single statement, one row, whitelisted column: concurrent calls serialise in SQLite.
    const assign = col === 'read_through' ? 'MAX(read_through,excluded.read_through)'
      : col === 'pinned_at' && action === 'pin' ? 'CASE WHEN pinned_at>0 THEN pinned_at ELSE excluded.pinned_at END'
        : 'excluded.' + col;
    db.prepare(`INSERT INTO member_conversation_state(member_id,conversation_id,${col},updated_at) VALUES(?,?,?,?)
      ON CONFLICT(member_id,conversation_id) DO UPDATE SET ${col}=${assign}, updated_at=excluded.updated_at`)
      .run(auth.member.id, conv.id, value, at);
    return { id: conv.id, state: stateOf(memberById(auth.member.id), conv.id, at) };
  }

  // Mark everything read. The global read cursor moves only when the caller can
  // read every conversation; a limited connection (scoped OAuth grants) instead
  // moves the per-conversation read point of each conversation it may read, so
  // conversations outside its grants keep their unread state.
  function markAllRead(auth) {
    const at = now();
    const all = db.prepare('SELECT id FROM conversations').all();
    const visible = all.filter(c => canAccess(auth, c.id));
    if (visible.length === all.length) {
      const maxId = db.prepare('SELECT COALESCE(MAX(id),0) id FROM messages').get().id;
      db.prepare('UPDATE members SET read_cursor=MAX(read_cursor,?) WHERE id=?').run(maxId, auth.member.id);
    } else {
      const upsert = db.prepare(`INSERT INTO member_conversation_state(member_id,conversation_id,read_through,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(member_id,conversation_id) DO UPDATE SET read_through=MAX(read_through,excluded.read_through), updated_at=excluded.updated_at`);
      for (const c of visible) {
        const top = maxIdIn(c.id);
        if (top) upsert.run(auth.member.id, c.id, top, at);
      }
    }
    return { marked_all_read: true, unread_total: list(auth, 'all').unread_total, at };
  }

  // A new message reopens a closed conversation for every member who had closed it.
  // Archived conversations stay archived.
  function reopenOnMessage(conversationId) {
    db.prepare('UPDATE member_conversation_state SET closed=0 WHERE conversation_id=? AND closed=1').run(conversationId);
  }

  // True when this member's conversation is muted or archived at `at`; used by every wake path.
  function wakeSuppressed(memberId, conversationId, at = now()) {
    return !mayWake(rowFor(memberId, conversationId), at);
  }

  // Read points for the inbox and the pending probe.
  function readThrough(memberId, conversationId) {
    return rowFor(memberId, conversationId).read_through;
  }

  // Per-conversation flags used by summaries, so they agree with list().
  function flagsFor(memberId, conversationId, at = now()) {
    const row = rowFor(memberId, conversationId);
    return { read_through: row.read_through, archived: !!row.archived, muted: muteActive(row.mute_until, at) };
  }

  return { list, apply, conversationFor, stateOf, reopenOnMessage, wakeSuppressed, readThrough, flagsFor, unreadCount };
}
