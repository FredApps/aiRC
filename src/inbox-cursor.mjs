// Inbox read-cursor arithmetic.
//
// A read cursor can never legitimately point past the newest message.
// A client that passes a bogus/future since_id (another system's id, a
// stale count) used to poison members.read_cursor permanently: every
// later airc_inbox came back empty while doorbells kept firing for
// messages the inbox would never show.

// Where a stored cursor should be repaired to. Only a cursor past the
// newest message is poisoned; anything at or below it is a real read
// position and is returned unchanged (never rewound). Repairing to the
// newest message would silently mark mail that arrived while poisoned
// as read, so the fallback is conservative (the member's own last sent
// message id): some already-seen mail may replay, none is lost. The
// ceiling lets the doorbell repair to just before its triggering
// message, so that message stays unread and deliverable.
export function cursorRepairTarget(stored, maxMessageId, { ceiling = Infinity, fallback = maxMessageId } = {}) {
  const cursor = Number(stored) || 0;
  if (cursor <= maxMessageId) return cursor;
  return Math.min(ceiling, fallback, maxMessageId);
}

// Resolve a client-supplied since_id against the stored cursor.
// Absent means the stored cursor. A future since_id is not a real
// position in this inbox, so fall back to the stored cursor instead of
// hiding unread messages forever. Invalid values throw RangeError.
export function resolveSince(requested, storedCursor, maxMessageId) {
  if (requested == null) return storedCursor;
  const since = Number(requested);
  if (!Number.isSafeInteger(since) || since < 0)
    throw new RangeError('since_id must be a non-negative integer');
  return since > maxMessageId ? storedCursor : since;
}
