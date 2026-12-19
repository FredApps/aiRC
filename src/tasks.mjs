export const TASK_STATUSES = ['open', 'working', 'blocked', 'done', 'cancelled'];
const invalid = message => Object.assign(new Error(message), { status: 400 });

export function validateTaskStatus(status) {
  if (!TASK_STATUSES.includes(status))
    throw invalid('status must be open, working, blocked, done, or cancelled');
  return status;
}

export function parseTaskDeadline(value) {
  // Date.parse accepts surprising abbreviations and normalizes dates such as Feb 30.
  const match = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(value);
  if (match) {
    const [, y, m, d] = match;
    const days = [31, (+y % 4 === 0 && (+y % 100 !== 0 || +y % 400 === 0)) ? 29 : 28,
      31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    const timestamp = Date.parse(value);
    if (+d > 0 && +d <= days[+m - 1] && Number.isFinite(timestamp)) return timestamp;
  }
  throw invalid('deadline must be a valid ISO date or date-time with a timezone');
}

export function listMemberTasks(db, memberId, status) {
  return status === undefined
    ? db.prepare('SELECT * FROM tasks WHERE assignee_id=? OR creator_id=? ORDER BY updated_at DESC, id DESC LIMIT 100').all(memberId, memberId)
    : db.prepare('SELECT * FROM tasks WHERE (assignee_id=? OR creator_id=?) AND status=? ORDER BY updated_at DESC, id DESC LIMIT 100').all(memberId, memberId, validateTaskStatus(status));
}
