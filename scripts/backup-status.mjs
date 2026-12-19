// Backup heartbeat writer, invoked by scripts/backup.ps1 after each run.
// Usage: node scripts/backup-status.mjs success|failure <status-file> [snapshot-or-error]
import { writeBackupStatus } from '../src/backup-status.mjs';

const [mode, file, detail] = process.argv.slice(2);
if (!['success', 'failure'].includes(mode) || !file) {
  console.error('usage: backup-status.mjs success|failure <status-file> [snapshot-or-error]');
  process.exit(2);
}
writeBackupStatus(file, mode === 'success'
  ? { ok: true, snapshot: detail || null }
  : { ok: false, error: detail || 'backup failed' });
