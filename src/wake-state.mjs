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
