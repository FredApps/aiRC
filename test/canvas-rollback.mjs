import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runBackup, verifySnapshot } from '../scripts/backup-db.mjs';
import { openDb } from '../src/db.mjs';

test('canvas upgrade is repeatable and a verified snapshot restores pre-canvas tasks and media', t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'airc-rollback-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data'), mediaDir = join(dataDir, 'media');
  const dbFile = join(dataDir, 'airc.sqlite'), file = join(mediaDir, 'note.txt');
  const envFile = join(root, 'runtime.env'), keyFile = join(root, 'key');
  fs.writeFileSync(envFile, 'DATA_DIR=' + dataDir + '\n');
  fs.writeFileSync(keyFile, Buffer.alloc(32, 7));

  // Reuse the current non-canvas schema without requiring Git history in CI.
  let db = openDb(dataDir, mediaDir);
  for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'revoke_workflow_mcp_*'").all())
    db.exec('DROP TRIGGER "' + name.replaceAll('"', '""') + '"');
  db.exec(`DROP TRIGGER revoke_member_bridges; DROP TABLE bridge_tokens;
    DROP TABLE workflow_mcp_grants; DROP TABLE workflow_offers; DROP TABLE workflow_tasks;
    DROP TABLE workflow_agents; DROP TABLE workflow_members; DROP TABLE workflows;`);
  db.exec(`INSERT INTO members(id, handle, display_name, type, created_at) VALUES ('a','anna','Anna','human',1);
    INSERT INTO members(id, handle, display_name, type, owner_id, created_at) VALUES ('b','scout','Scout','dot','a',1);
    INSERT INTO tasks(id,title,creator_id,assignee_id,status,created_at,updated_at)
      VALUES ('old','Existing task','a','b','working',1,1);`);
  fs.writeFileSync(file, 'hello');
  db.prepare('INSERT INTO attachments(id,message_id,storage_path,size,created_at) VALUES(?,1,?,5,1)').run('note', file);
  const original = db.prepare('SELECT * FROM tasks').all();
  db.close();
  const { snapshot } = runBackup({ dataDir, mediaDir, envFile, keyFile, backupRoot: join(root, 'backups') });
  assert.equal(verifySnapshot(snapshot, keyFile).mediaReferences, 1);

  db = openDb(dataDir, mediaDir);
  assert.deepEqual(db.prepare('SELECT * FROM tasks').all(), original);
  db.exec(`INSERT INTO workflows(id,owner_id,title) VALUES ('w','a','Release');
    INSERT INTO tasks(id,title,creator_id,created_at,updated_at) VALUES ('new','Review','a',2,2);
    INSERT INTO workflow_tasks(workflow_id,task_id,deps) VALUES ('w','new','[]');`);
  db.close();
  db = openDb(dataDir, mediaDir);
  assert.equal(db.prepare('SELECT task_id FROM workflow_tasks').get().task_id, 'new');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.close();

  fs.renameSync(dataDir, join(root, 'upgraded'));
  fs.mkdirSync(dataDir);
  fs.copyFileSync(join(snapshot, 'airc.sqlite'), dbFile);
  fs.cpSync(join(snapshot, 'media'), mediaDir, { recursive: true });
  const restored = new DatabaseSync(dbFile, { readOnly: true });
  try {
    assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(restored.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(restored.prepare("SELECT name FROM sqlite_schema WHERE name IN ('workflows','bridge_tokens','revoke_member_bridges')").get(), undefined);
    assert.deepEqual(restored.prepare('SELECT * FROM tasks').all(), original);
    assert.equal(fs.readFileSync(restored.prepare('SELECT storage_path FROM attachments').get().storage_path, 'utf8'), 'hello');
  } finally {
    restored.close();
  }
});
