import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { publishMessageWithAttachments } from '../src/message-attachments.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'airc-attachment-post-'));
  const db = new DatabaseSync(join(root, 'posts.sqlite'));
  const reader = new DatabaseSync(join(root, 'posts.sqlite'));
  t.after(() => {
    reader.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  db.exec("CREATE TABLE messages(id TEXT PRIMARY KEY, signature TEXT); CREATE TABLE attachments(path TEXT PRIMARY KEY, message_id TEXT);");
  let nextFile = 0;
  const prepare = (value, own) => {
    const file = join(root, 'upload-' + nextFile++);
    own(file);
    writeFileSync(file, value);
    return file;
  };
  const read = () => [
    reader.prepare('SELECT id, signature FROM messages').all().map(row => [row.id, row.signature]),
    reader.prepare('SELECT COUNT(*) AS n FROM attachments').get().n,
  ];
  const paths = () => readdirSync(root).filter(file => file.startsWith('upload-'));
  const commit = files => {
    const id = 'idempotent-message';
    const existing = db.prepare('SELECT id FROM messages WHERE id=?').get(id);
    if (existing) return { deduplicated: true };
    db.prepare('INSERT INTO messages VALUES (?,NULL)').run(id);
    for (const file of files) db.prepare('INSERT INTO attachments VALUES (?,?)').run(file, id);
    db.prepare('UPDATE messages SET signature=? WHERE id=?').run('signed', id);
    return { deduplicated: false };
  };
  return { db, root, read, paths, prepare, commit };
}

test('failed later attachment leaves nothing visible; the same message can be retried', async t => {
  const { db, read, paths, prepare, commit } = fixture(t);
  await assert.rejects(publishMessageWithAttachments(db, ['first', 'second'], async (value, own) => {
    assert.deepEqual(read(), [[], 0]);
    if (value === 'second') throw new Error('mock write failure');
    return prepare(value, own);
  }, commit), /mock write failure/);
  assert.deepEqual(read(), [[], 0]);
  assert.deepEqual(paths(), []);

  assert.deepEqual(await publishMessageWithAttachments(db, ['first', 'second'], prepare, commit), { deduplicated: false });
  assert.deepEqual(read(), [[['idempotent-message', 'signed']], 2]);
  assert.equal(paths().length, 2);
});

test('rollback removes staged files but never another message’s files', async t => {
  const { db, root, read, paths, prepare, commit } = fixture(t);
  const previous = join(root, 'upload-existing');
  writeFileSync(previous, 'kept');
  await assert.rejects(publishMessageWithAttachments(db, ['first'], prepare, files => {
    commit(files);
    assert.deepEqual(read(), [[], 0]);
    throw new Error('mock metadata failure');
  }), /mock metadata failure/);
  assert.deepEqual(read(), [[], 0]);
  assert.ok(existsSync(previous));
  assert.deepEqual(paths(), ['upload-existing']);
});

test('a retry staged concurrently cleans its own files without removing the winner', async t => {
  const { db, read, paths, prepare, commit } = fixture(t);
  let start, resume;
  const started = new Promise(resolve => { start = resolve; });
  const blocked = new Promise(resolve => { resume = resolve; });
  const competing = publishMessageWithAttachments(db, ['retry'], async (value, own) => {
    const file = prepare(value, own);
    start();
    await blocked;
    return file;
  }, commit);
  await started;
  try {
    assert.deepEqual(await publishMessageWithAttachments(db, ['winner'], prepare, commit), { deduplicated: false });
  } finally {
    resume();
  }
  assert.deepEqual(await competing, { deduplicated: true });
  assert.deepEqual(read(), [[['idempotent-message', 'signed']], 1]);
  assert.deepEqual(paths(), ['upload-1']);
});
