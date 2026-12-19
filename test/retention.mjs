import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.mjs';
import { purgeExpiredMessages } from '../src/retention.mjs';

const day = 864e5;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-retention-'));
const media = path.join(work, 'media');
let db;
try {
  db = openDb(path.join(work, 'data'), media);
  const convo = db.prepare('INSERT INTO conversations(id, kind, name, created_at, retention_days) VALUES(?,?,?,?,?)');
  convo.run('brief', 'room', 'Brief', 0, 1);
  convo.run('later', 'room', 'Later', 0, 2);
  convo.run('forever', 'room', 'Forever', 0, 0);
  const msg = db.prepare('INSERT INTO messages(conversation_id, sender_id, body, created_at) VALUES(?,?,?,?)');
  const old = msg.run('brief', 'member', 'old', 0).lastInsertRowid;
  const newer = msg.run('later', 'member', 'newer', day).lastInsertRowid;
  const boundary = msg.run('brief', 'member', 'at cutoff', day).lastInsertRowid;
  const keep = msg.run('forever', 'member', 'keep', 0).lastInsertRowid;
  function write(name) {
    const file = path.join(media, name);
    fs.writeFileSync(file, name);
    return file;
  }
  const shared = write('shared.png');
  const thumb = write('shared.png.thumb.jpg');
  const channel = write('channel-blob');
  const onlyOld = write('only-old.png');
  const onlyOldThumb = write('only-old.png.thumb.jpg');
  const permanent = write('permanent.png');
  const attach = db.prepare('INSERT INTO attachments(id, message_id, storage_path, thumb_path, created_at) VALUES(?,?,?,?,?)');
  attach.run('old-shared', old, shared, thumb, 0);
  attach.run('old-channel', old, channel, null, 0);
  attach.run('old-only', old, onlyOld, onlyOldThumb, 0);
  attach.run('new-shared', newer, shared, thumb, day);
  attach.run('permanent', keep, permanent, null, 0);
  db.prepare('INSERT INTO channel_files(id, conversation_id, storage_path, created_at) VALUES(?,?,?,?)').run('channel', 'forever', channel, 0);

  const message = db.prepare('SELECT body, deleted FROM messages WHERE id = ?');
  const attachmentCount = db.prepare('SELECT count(*) AS count FROM attachments WHERE message_id = ?');
  // A failed metadata update must leave both the original rows and files intact.
  db.exec("CREATE TRIGGER refuse_expiry BEFORE UPDATE OF deleted ON messages WHEN OLD.body = 'old' BEGIN SELECT RAISE(ABORT, 'refused'); END");
  assert.throws(() => purgeExpiredMessages(db, 2 * day), /refused/);
  assert.equal(attachmentCount.get(old).count, 3);
  assert.equal(message.get(old).deleted, 0);
  assert.equal(fs.readFileSync(onlyOld, 'utf8'), 'only-old.png');
  db.exec('DROP TRIGGER refuse_expiry');

  purgeExpiredMessages(db, 2 * day);
  assert.equal(message.get(old).deleted, 1);
  assert.equal(message.get(old).body, '');
  assert.equal(attachmentCount.get(old).count, 0);
  assert.equal(message.get(boundary).deleted, 0, 'cutoff uses strict inequality');
  assert.equal(attachmentCount.get(newer).count, 1);
  for (const file of [shared, thumb, channel, permanent]) assert.equal(fs.readFileSync(file, 'utf8'), path.basename(file));
  for (const file of [onlyOld, onlyOldThumb]) assert.equal(fs.existsSync(file), false);

  purgeExpiredMessages(db, 4 * day);
  assert.equal(message.get(newer).deleted, 1);
  assert.equal(attachmentCount.get(newer).count, 0);
  for (const file of [shared, thumb]) assert.equal(fs.existsSync(file), false);
  for (const file of [channel, permanent]) assert.equal(fs.readFileSync(file, 'utf8'), path.basename(file));
  assert.equal(message.get(keep).deleted, 0);
  console.log('Retention preserves shared attachments, thumbnails, and channel files until their final reference.');
} finally {
  db?.close();
  fs.rmSync(work, { recursive: true, force: true });
}
