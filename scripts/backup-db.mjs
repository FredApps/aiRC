import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
const dest = process.argv[2];
if (!dest) { console.error('usage: backup-db.mjs <dest.db>'); process.exit(1); }
fs.rmSync(dest, { force: true });
const db = new DatabaseSync('C:/ProgramData/aiRC/data/airc.sqlite', { readOnly: true });
db.exec(`VACUUM INTO '${dest.replace(/\\/g, '/').replace(/'/g, "''")}'`);
db.close();
console.log('db backup ok:', dest);
