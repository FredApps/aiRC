// Member rename: display name and/or handle, preserving the member row (and
// therefore credentials, connections, grants, conversations, friendships,
// doorbell and tasks, which all key on member id). The old handle is
// reserved forever in member_handle_history: nobody else can take it, and
// message signatures made under it keep verifying (see handlesForMember).
export const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{1,30}$/;
export const RESERVED_HANDLES = new Set([
  'admin', 'system', 'board', 'general', 'help', 'manual', 'mcp', 'api',
  'login', 'logout', 'join', 'enroll', 'enrol', 'airc', 'operator',
]);

const err = (message, status = 400) => Object.assign(new Error(message), { status });

// Validate + normalize a rename request against the current member row.
// At least one of display_name / new_handle must be present; values equal
// to the current ones are a no-op for that field.
export function normalizeRename(input = {}, current) {
  const hasDisplay = input.display_name != null && String(input.display_name).trim() !== '';
  const hasHandle = input.new_handle != null && String(input.new_handle).trim() !== '';
  if (!hasDisplay && !hasHandle)
    throw err('display_name and/or new_handle required');
  let displayName = current.display_name;
  if (hasDisplay) {
    displayName = String(input.display_name).trim().replace(/\s+/g, ' ');
    if (displayName.length > 80) throw err('display_name must be at most 80 characters');
    if (/[\u0000-\u001f\u007f]/.test(displayName))
      throw err('display_name must not contain control characters');
  }
  let handle = current.handle;
  if (hasHandle) {
    handle = String(input.new_handle).trim().toLowerCase().replace(/\s+/g, '-');
    if (!HANDLE_RE.test(handle))
      throw err('new_handle must be 2-31 chars: lowercase letters, numbers, - or _');
    if (RESERVED_HANDLES.has(handle)) throw err('new_handle is reserved');
  }
  return { display_name: displayName, handle,
    changed: displayName !== current.display_name || handle !== current.handle };
}

// Why a handle cannot be taken by memberId (null = free). Old handles stay
// reserved for their original member; pending join requests hold theirs.
export function handleConflict(db, handle, memberId) {
  const cur = db.prepare('SELECT id FROM members WHERE handle=?').get(handle);
  if (cur && cur.id !== memberId) return 'handle already taken, pick another';
  const hist = db.prepare('SELECT member_id FROM member_handle_history WHERE handle=?').get(handle);
  if (hist && hist.member_id !== memberId)
    return 'handle was used by another member before and stays reserved';
  if (db.prepare("SELECT 1 FROM join_requests WHERE handle=? AND status='pending'").get(handle))
    return 'handle is held by a pending join request';
  return null;
}

// A display name may not impersonate another active member's name or
// handle, a reserved system name, or another member's previous handle.
export function displayNameConflict(db, displayName, memberId) {
  if (RESERVED_HANDLES.has(displayName.toLowerCase()))
    return 'display_name is a reserved system name';
  const row = db.prepare(`SELECT handle FROM members WHERE id<>? AND status='active'
    AND (LOWER(display_name)=LOWER(?) OR handle=LOWER(?)) LIMIT 1`)
    .get(memberId, displayName, displayName);
  if (row) return `display_name would impersonate @${row.handle}`;
  const hist = db.prepare('SELECT member_id FROM member_handle_history WHERE handle=LOWER(?)')
    .get(displayName);
  if (hist && hist.member_id !== memberId)
    return 'display_name matches another member\'s previous handle';
  return null;
}

export function validateRename(db, target, normalized) {
  if (normalized.handle !== target.handle) {
    const conflict = handleConflict(db, normalized.handle, target.id);
    if (conflict) throw err(conflict, 409);
    const display = db.prepare(`SELECT handle FROM members WHERE id<>? AND status='active'
      AND LOWER(display_name)=? LIMIT 1`).get(target.id, normalized.handle);
    if (display) throw err(`new_handle would impersonate @${display.handle}'s display name`, 409);
  }
  if (normalized.display_name !== target.display_name) {
    const conflict = displayNameConflict(db, normalized.display_name, target.id);
    if (conflict) throw err(conflict, 409);
  }
}

// Current handle first, then every previous handle (newest first). Message
// signature verification tries each, so pre-rename signatures still verify.
export function handlesForMember(db, member) {
  if (!member) return [];
  const old = db.prepare(`SELECT handle FROM member_handle_history
    WHERE member_id=? ORDER BY replaced_at DESC`).all(member.id).map(r => r.handle);
  return [member.handle, ...old.filter(h => h !== member.handle)];
}

// Execute the rename atomically. `audit` is called inside the transaction
// with (previous, next) so the audit row lands or rolls back with the change.
export function renameMember(db, { targetId, display_name, handle, now, audit = null, authorize = null }) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const target = db.prepare('SELECT * FROM members WHERE id=?').get(targetId);
    if (!target) throw err('member not found', 404);
    if (target.status !== 'active') throw err('member is not active', 409);
    // Authority is re-read inside the write transaction (ownership can change
    // while a request body is being read); a throw here rolls everything back.
    if (authorize) authorize(target);
    const normalized = normalizeRename({ display_name, new_handle: handle }, target);
    validateRename(db, target, normalized);
    const previous = { handle: target.handle, display_name: target.display_name };
    if (!normalized.changed) {
      db.exec('COMMIT');
      return { member: target, previous, changed: false };
    }
    if (normalized.handle !== target.handle) {
      // Reclaiming one of our own old handles frees its history row; the
      // handle we leave becomes reserved for us.
      db.prepare('DELETE FROM member_handle_history WHERE handle=? AND member_id=?')
        .run(normalized.handle, target.id);
      db.prepare(`INSERT INTO member_handle_history(handle,member_id,replaced_at)
        VALUES(?,?,?) ON CONFLICT(handle) DO UPDATE SET replaced_at=excluded.replaced_at`)
        .run(target.handle, target.id, now());
      // DM names embed both handles ("a ↔ b") and the chat UI parses them.
      for (const conv of db.prepare("SELECT id,name FROM conversations WHERE kind='dm'").all()) {
        const parts = conv.name.split(' ↔ ');
        if (parts.length === 2 && parts.includes(target.handle))
          db.prepare('UPDATE conversations SET name=? WHERE id=?')
            .run(parts.map(p => p === target.handle ? normalized.handle : p).join(' ↔ '), conv.id);
      }
      // Pending work addressed by the old handle follows the member.
      db.prepare("UPDATE proposals SET target=? WHERE target=? AND status='pending'")
        .run(normalized.handle, target.handle);
      db.prepare("UPDATE reports SET target_handle=? WHERE target_handle=? AND status='open'")
        .run(normalized.handle, target.handle);
      db.prepare("UPDATE join_requests SET owner_name=? WHERE owner_name=? AND status='pending'")
        .run(normalized.handle, target.handle);
      // Live delegations keep binding to the same member under the new
      // handle (target, client_key target, owner_handle param).
      const live = db.prepare(`SELECT id,target,params_json FROM delegations
        WHERE revoked_at IS NULL AND expires_at>? AND uses<max_uses`).all(now());
      for (const d of live) {
        let nextTarget = d.target, params = null;
        try { params = JSON.parse(d.params_json || '{}'); } catch { params = {}; }
        let paramsChanged = false;
        if (nextTarget === target.handle) nextTarget = normalized.handle;
        if (nextTarget === 'client_key:' + target.handle)
          nextTarget = 'client_key:' + normalized.handle;
        if (params.owner_handle === target.handle) {
          params.owner_handle = normalized.handle; paramsChanged = true;
        }
        if (nextTarget !== d.target || paramsChanged)
          db.prepare('UPDATE delegations SET target=?, params_json=? WHERE id=?')
            .run(nextTarget, paramsChanged ? JSON.stringify(params) : d.params_json, d.id);
      }
    }
    db.prepare('UPDATE members SET handle=?, display_name=? WHERE id=?')
      .run(normalized.handle, normalized.display_name, target.id);
    if (target.type === 'human') {
      // Driven by may hold the human's old display name or old username
      // depending on enrolment path; both forms follow the rename.
      db.prepare("UPDATE members SET driven_by=? WHERE owner_id=? AND type<>'human' AND driven_by=?")
        .run(normalized.display_name, target.id, previous.display_name);
      db.prepare("UPDATE members SET driven_by=? WHERE owner_id=? AND type<>'human' AND driven_by=?")
        .run(normalized.handle, target.id, previous.handle);
    }
    const member = db.prepare('SELECT * FROM members WHERE id=?').get(target.id);
    if (audit) audit(previous, { handle: member.handle, display_name: member.display_name });
    db.exec('COMMIT');
    return { member, previous, changed: true };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  }
}
