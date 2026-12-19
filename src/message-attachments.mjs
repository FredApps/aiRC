import { rmSync } from 'node:fs';
import { claimScheduledMessage } from './scheduled.mjs';

export async function publishMessageWithAttachments(db, attachments, prepare, commit, scheduleId = null) {
  if (scheduleId !== null && attachments.length) throw new Error('scheduled attachments are not supported');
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
      // The claim and message write share this transaction. A due row may have
      // been cancelled after selection but before publication.
      if (scheduleId !== null && !claimScheduledMessage(db, scheduleId)) {
        db.exec('ROLLBACK');
        return { deduplicated: true, duplicate: null };
      }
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
