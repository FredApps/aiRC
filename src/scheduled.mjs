// Scheduled delivery owns its acknowledgement: the row and message commit together.
export function persistScheduledMessage(db, scheduleId, write) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const claimed = db.prepare('UPDATE scheduled SET sent=1, failure_reason=NULL, next_attempt_at=NULL WHERE id=? AND sent=0 AND failed_at IS NULL').run(scheduleId);
    if (!claimed.changes) {
      db.exec('ROLLBACK');
      return null;
    }
    const result = write();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function refuseScheduledDelivery(reason) {
  throw Object.assign(new Error(reason), { scheduledFailure: reason });
}

export function createScheduledDelivery({ db, now, send }) {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      const at = now();
      const due = db.prepare(`SELECT * FROM scheduled WHERE sent=0 AND failed_at IS NULL
        AND send_at<=? AND COALESCE(next_attempt_at, send_at)<=? ORDER BY COALESCE(next_attempt_at, send_at), id`).all(at, at);
      for (const row of due) {
        try {
          await send(row);
        } catch (error) {
          const terminal = error?.scheduledFailure ||
            ([400, 403, 404].includes(error?.status) ? 'delivery_rejected' : null);
          const reason = terminal || (error?.status === 429 ? 'rate_limited' : 'temporary_failure');
          const at = now();
          db.prepare('UPDATE scheduled SET failure_reason=?, failed_at=?, next_attempt_at=? WHERE id=? AND sent=0 AND failed_at IS NULL')
            .run(reason, terminal ? at : null, terminal ? null : at + 60_000, row.id);
        }
      }
    } finally {
      running = false;
    }
  };
}
