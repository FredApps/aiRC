import { rmSync } from 'node:fs';

export async function publishMessageWithAttachments(db, attachments, prepare, commit) {
  const ownedFiles = new Set();
  let published = false;
  try {
    const prepared = [];
    for (const attachment of attachments) {
      prepared.push(await prepare(attachment, (file) => ownedFiles.add(file)));
    }

    // Keep staging (and thumbnail subprocesses) outside the database transaction.
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = commit(prepared);
      db.exec('COMMIT');
      published = !result.deduplicated;
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw error;
    }
  } finally {
    if (!published) {
      for (const file of ownedFiles) {
        try { rmSync(file, { force: true }); } catch (error) {
          console.warn('could not clean up staged attachment:', error.code);
        }
      }
    }
  }
}
