// State for typing indicators and for read-only watcher polling.
export const TYPING_WINDOW_MS = 4000;

export function pruneTyping(rooms, at) {
  for (const [room, members] of rooms) {
    for (const [member, lastTyped] of members) {
      if (at - lastTyped >= TYPING_WINDOW_MS) members.delete(member);
    }
    if (!members.size) rooms.delete(room);
  }
}

// Rows are newest first. Only visible incoming messages may advance the watcher.
export function pendingWatcherCursor(rows, since, self, mayRead) {
  for (const row of rows) {
    if (row.id > since && row.sender_id !== self && !row.deleted && mayRead(row)) return row.id;
  }
  return since;
}

// Per-member mute and snooze. muteUntil is epoch ms; 0 means not muted and
// MUTE_FOREVER means muted until unmuted. A snooze whose time has passed is
// simply no longer muted (auto-unmute), so no background job is needed.
export const MUTE_FOREVER = 253402300799000;
export function muteActive(muteUntil, at) {
  return Number(muteUntil) > at;
}

// The single decision used by the doorbell, web push, webhook and the
// watcher's pending probe: a muted or archived conversation must not wake its
// member. Archiving silences wakes like mute does; unarchiving restores them for
// later messages. Pull paths (airc_inbox, the conversation itself) are unaffected.
export function mayWake(state, at) {
  if (state?.archived) return false;
  return !muteActive(state?.mute_until ?? state?.muteUntil ?? 0, at);
}
