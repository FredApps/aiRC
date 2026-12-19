import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decrypt, readKey } from '../scripts/backup-crypto.mjs';
import { backupDatabase, runBackup, verifySnapshot } from '../scripts/backup-db.mjs';

function fixture(t, separateMedia = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-backup-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'runtime data');
  const mediaDir = separateMedia ? path.join(root, 'other volume', 'media') : path.join(dataDir, 'media');
  const envFile = path.join(root, 'runtime.env');
  const dbFile = path.join(dataDir, 'airc.sqlite');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(mediaDir, 'aa'), { recursive: true });
  const original = path.join(mediaDir, 'aa', 'original.txt');
  const thumb = path.join(mediaDir, 'aa', 'preview.jpg');
  const shared = path.join(mediaDir, 'aa', 'room.bin');
  fs.writeFileSync(original, 'synthetic attachment');
  fs.writeFileSync(thumb, 'preview');
  fs.writeFileSync(shared, 'channel file');
  fs.writeFileSync(envFile, 'DATA_DIR="' + dataDir + '"\nMEDIA_DIR="' + mediaDir + '"\n');
  const db = new DatabaseSync(dbFile);
  db.exec('CREATE TABLE attachments(storage_path TEXT, thumb_path TEXT, size INTEGER); CREATE TABLE channel_files(storage_path TEXT, size INTEGER)');
  db.prepare('INSERT INTO attachments VALUES(?,?,?)').run(original, thumb, 20);
  db.prepare('INSERT INTO channel_files VALUES(?,?)').run(shared, 12);
  db.close();
  const keyFile = path.join(root, 'key');
  fs.writeFileSync(keyFile, Buffer.alloc(32, 7));
  return { keyFile, root, dataDir, mediaDir, envFile, dbFile, original, thumb, shared, backupRoot: path.join(root, 'backups') };
}

test('keeps the last verified local snapshot if database, media copy, or verification fails', t => {
  const f = fixture(t);
  const first = runBackup(f).snapshot;
  const visible = () => fs.readdirSync(f.backupRoot);
  const expected = visible();
  fs.renameSync(f.dbFile, f.dbFile + '.old');
  assert.throws(() => runBackup(f));
  fs.renameSync(f.dbFile + '.old', f.dbFile);
  assert.deepEqual(visible(), expected);
  assert.throws(() => runBackup({ ...f, copyMedia(_from, to) {
    fs.mkdirSync(to);
    fs.writeFileSync(path.join(to, 'partial'), 'incomplete');
    throw new Error('simulated media I/O failure');
  } }), /simulated media I\/O failure/);
  assert.deepEqual(visible(), expected);
  fs.rmSync(f.thumb);
  assert.throws(() => runBackup(f));
  assert.deepEqual(visible(), expected);
  assert.equal(verifySnapshot(first, f.keyFile).mediaReferences, 3);
  assert.throws(() => backupDatabase(f.dbFile, path.join(first, 'airc.sqlite')), /already exists/);
  assert.equal(verifySnapshot(first, f.keyFile).mediaReferences, 3);
});

test('runtime env selects a separate media location; a local snapshot supports a full synthetic restore', t => {
  const f = fixture(t, true);
  const metadataRoot = path.join(f.root, 'off box');
  const currentEnv = { ...process.env, AIRC_BACKUP_KEY_FILE: f.keyFile };
  delete currentEnv.DATA_DIR;
  delete currentEnv.MEDIA_DIR;
  const proc = spawnSync(process.execPath, [
    '--env-file=' + f.envFile, 'scripts/backup-db.mjs', 'snapshot', f.backupRoot, f.envFile, metadataRoot,
  ], { encoding: 'utf8', env: currentEnv });
  assert.equal(proc.status, 0, proc.stderr);
  assert.match(proc.stderr, /cannot restore attachments/);
  const snapshot = path.join(f.backupRoot, fs.readdirSync(f.backupRoot)[0]);
  const metadata = path.join(metadataRoot, fs.readdirSync(metadataRoot)[0]);
  assert.equal(verifySnapshot(snapshot, f.keyFile).mediaReferences, 3);
  assert.deepEqual(fs.readdirSync(metadata).sort(), ['airc.sqlite.enc', 'backup.json', 'env.backup.enc']);
  const key = readKey(f.keyFile);
  const sealed = fs.readFileSync(path.join(metadata, 'airc.sqlite.enc'));
  assert.deepEqual(decrypt(sealed, key), fs.readFileSync(path.join(snapshot, 'airc.sqlite')));
  assert.deepEqual(decrypt(fs.readFileSync(path.join(metadata, 'env.backup.enc')), key), fs.readFileSync(f.envFile));
  assert.throws(() => decrypt(sealed, Buffer.alloc(32)));
  sealed[36] ^= 1;
  assert.throws(() => decrypt(sealed, key));
  assert.throws(() => verifySnapshot(metadata), /does not contain a complete/);
  fs.rmSync(f.mediaDir, { recursive: true });
  fs.rmSync(f.dbFile);
  fs.cpSync(path.join(snapshot, 'media'), f.mediaDir, { recursive: true });
  fs.copyFileSync(path.join(snapshot, 'airc.sqlite'), f.dbFile);
  const restored = new DatabaseSync(f.dbFile, { readOnly: true });
  for (const row of restored.prepare('SELECT storage_path FROM attachments UNION ALL SELECT storage_path FROM channel_files').all())
    assert.ok(fs.statSync(row.storage_path).isFile());
  restored.close();
  assert.equal(fs.readFileSync(f.original, 'utf8'), 'synthetic attachment');
  assert.equal(fs.readFileSync(f.thumb, 'utf8'), 'preview');
  assert.equal(fs.readFileSync(f.shared, 'utf8'), 'channel file');
});

test('new same-day snapshots are distinct and do not overwrite an earlier one', t => {
  const f = fixture(t);
  const a = runBackup(f).snapshot;
  const b = runBackup(f).snapshot;
  assert.notEqual(a, b);
  assert.equal(verifySnapshot(a, f.keyFile).mediaReferences, 3);
  assert.equal(verifySnapshot(b, f.keyFile).mediaReferences, 3);
});

test('Windows wrapper backs up configured media using the installed working directory', { skip: process.platform !== 'win32' }, t => {
  const f = fixture(t, true);
  const installRoot = path.join(f.root, 'installed instance');
  const current = path.join(installRoot, 'current');
  fs.mkdirSync(current, { recursive: true });
  fs.mkdirSync(path.join(installRoot, 'backup-keys'));
  fs.copyFileSync(f.keyFile, path.join(installRoot, 'backup-keys', 'backup.key'));
  const relData = path.relative(current, f.dataDir);
  const relMedia = path.relative(current, f.mediaDir);
  const env = { ...process.env };
  delete env.DATA_DIR;
  delete env.MEDIA_DIR;
  fs.writeFileSync(path.join(installRoot, '.env'), 'DATA_DIR="' + relData + '"\nMEDIA_DIR="' + relMedia + '"\n');
  const proc = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', path.resolve('scripts/backup.ps1'),
    '-InstallRoot', installRoot, '-BackupRoot', f.backupRoot, '-NoOffBox'], { encoding: 'utf8', env });
  if (proc.status !== 0) {
    const probe = spawnSync(process.execPath, ['--env-file=' + path.join(installRoot, '.env'), '-e',
      'console.log(JSON.stringify({ cwd: process.cwd(), data: process.env.DATA_DIR, media: process.env.MEDIA_DIR }))'],
    { cwd: current, encoding: 'utf8', env });
    assert.fail((proc.error || proc.stderr) + '\nSynthetic configuration: ' + probe.stdout +
      '\nSynthetic media expected: ' + f.mediaDir);
  }
  const snapshot = path.join(f.backupRoot, fs.readdirSync(f.backupRoot)[0]);
  fs.rmSync(f.mediaDir, { recursive: true });
  assert.equal(verifySnapshot(snapshot, f.keyFile).mediaReferences, 3);
});
