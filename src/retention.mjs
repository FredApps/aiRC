import fs from 'node:fs';

const DAY = 864e5;

export function purgeExpiredMessages(db, at) {
  const conversations = db.prepare('SELECT id, retention_days FROM conversations WHERE retention_days > 0').all();
  if (!conversations.length) return;

  const candidates = new Set();
  const attached = db.prepare(`
    SELECT a.storage_path, a.thumb_path
    FROM attachments a JOIN messages m ON m.id = a.message_id
    WHERE m.conversation_id = ? AND m.created_at < ? AND m.deleted = 0
  `);
  const detach = db.prepare(`
    DELETE FROM attachments WHERE message_id IN (
      SELECT id FROM messages WHERE conversation_id = ? AND created_at < ? AND deleted = 0
    )
  `);
  const expire = db.prepare(`
    UPDATE messages SET deleted = 1, body = ''
    WHERE conversation_id = ? AND created_at < ? AND deleted = 0
  `);

  db.exec('BEGIN');
  try {
    for (const c of conversations) {
      const cutoff = at - c.retention_days * DAY;
      for (const { storage_path, thumb_path } of attached.all(c.id, cutoff)) {
        if (storage_path) candidates.add(storage_path);
        if (thumb_path) candidates.add(thumb_path);
      }
      detach.run(c.id, cutoff);
      expire.run(c.id, cutoff);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  // Only remove unreferenced bytes, after the database change has committed.
  // Keep the reference check and unlink synchronous, with no event-loop gap.
  const referenced = db.prepare(`
    SELECT 1 FROM attachments WHERE storage_path = ? OR thumb_path = ?
    UNION ALL
    SELECT 1 FROM channel_files WHERE storage_path = ?
    LIMIT 1
  `);
  for (const file of candidates) {
    if (referenced.get(file, file, file)) continue;
    try { fs.rmSync(file, { force: true }); } catch {}
  }
}
