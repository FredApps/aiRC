// Called inside the publishing transaction; never acknowledge a cancelled row.
export function claimScheduledMessage(db, scheduleId) {
  return db.prepare(`UPDATE scheduled SET sent=1, failure_reason=NULL, next_attempt_at=NULL
    WHERE id=? AND sent=0 AND failed_at IS NULL AND cancelled_at IS NULL`).run(scheduleId).changes !== 0;
}

// Scheduled delivery owns its acknowledgement: the row and message commit together.
export function persistScheduledMessage(db, scheduleId, write) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!claimScheduledMessage(db, scheduleId)) {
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
      const due = db.prepare(`SELECT * FROM scheduled WHERE sent=0 AND failed_at IS NULL AND cancelled_at IS NULL
        AND send_at<=? AND COALESCE(next_attempt_at, send_at)<=? ORDER BY COALESCE(next_attempt_at, send_at), id`).all(at, at);
      const pending = db.prepare('SELECT 1 FROM scheduled WHERE id=? AND sent=0 AND failed_at IS NULL AND cancelled_at IS NULL');
      for (const row of due) {
        if (!pending.get(row.id)) continue;
        try {
          await send(row);
        } catch (error) {
          const terminal = error?.scheduledFailure ||
            ([400, 403, 404].includes(error?.status) ? 'delivery_rejected' : null);
          const reason = terminal || (error?.status === 429 ? 'rate_limited' : 'temporary_failure');
          const at = now();
          db.prepare('UPDATE scheduled SET failure_reason=?, failed_at=?, next_attempt_at=? WHERE id=? AND sent=0 AND failed_at IS NULL AND cancelled_at IS NULL')
            .run(reason, terminal ? at : null, terminal ? null : at + 60_000, row.id);
        }
      }
    } finally {
      running = false;
    }
  };
}

const badRequest = message => Object.assign(new Error(message), { status: 400 });

export function listScheduledMessages(db, senderId, opts = {}) {
  const { status = 'all', limit = 50, cursor } = opts;
  if (!['all', 'pending', 'history'].includes(status)) throw badRequest('status must be all, pending, or history');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw badRequest('limit must be an integer from 1 to 100');
  const pending = status === 'pending';
  const filter = pending ? ' AND sent=0 AND failed_at IS NULL AND cancelled_at IS NULL'
    : status === 'history' ? ' AND (sent=1 OR failed_at IS NOT NULL OR cancelled_at IS NOT NULL)' : '';
  const order = pending ? 'ASC' : 'DESC';
  const after = pending ? '>' : '<';
  const sortTime = pending ? 'COALESCE(next_attempt_at, send_at)' : 'send_at';
  const params = [senderId];
  let page = '';
  if (cursor !== undefined) {
    try {
      if (typeof cursor !== 'string' || cursor.length > 300 || !/^[\w-]+$/.test(cursor)) throw new Error();
      const key = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      if (!Array.isArray(key) || key.length !== 3 || key[0] !== status ||
          !Number.isSafeInteger(key[1]) || typeof key[2] !== 'string' || !key[2] || key[2].length > 100) throw new Error();
      page = ' AND (' + sortTime + ',id) ' + after + ' (?,?)';
      params.push(key[1], key[2]);
    } catch { throw badRequest('invalid scheduled-message cursor for this status'); }
  }
  const rows = db.prepare('SELECT id,conversation_id,body,send_at,sent,failed_at,failure_reason,next_attempt_at,cancelled_at,' +
    sortTime + ' AS sort_time FROM scheduled WHERE sender_id=?' + filter + page +
    ' ORDER BY sort_time ' + order + ', id ' + order + ' LIMIT ?').all(...params, limit + 1);
  const more = rows.length > limit;
  if (more) rows.pop();
  const last = rows.at(-1);
  const next_cursor = more ? Buffer.from(JSON.stringify([status, last.sort_time, last.id])).toString('base64url') : null;
  return { scheduled: rows.map(({ sort_time, ...row }) => row), next_cursor };
}

export function cancelScheduledMessage(db, senderId, scheduleId, now) {
  if (typeof scheduleId !== 'string' || !scheduleId) throw badRequest('a scheduled-message ID is required');
  const cancelled = db.prepare(`UPDATE scheduled SET cancelled_at=?, next_attempt_at=NULL
    WHERE sender_id=? AND id=? AND sent=0 AND failed_at IS NULL AND cancelled_at IS NULL`).run(now, senderId, scheduleId);
  if (cancelled.changes) return { ok: true, id: scheduleId, cancelled_at: now };
  const row = db.prepare('SELECT sent, failed_at, cancelled_at FROM scheduled WHERE sender_id=? AND id=?').get(senderId, scheduleId);
  if (!row) throw Object.assign(new Error('scheduled message not found'), { status: 404 });
  if (row.cancelled_at != null) return { ok: true, id: scheduleId, cancelled_at: row.cancelled_at };
  throw Object.assign(new Error(row.sent ? 'scheduled message was already sent' : 'scheduled message is no longer pending'), { status: 409 });
}
