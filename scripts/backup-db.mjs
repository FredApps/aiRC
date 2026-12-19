import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { DATA_DIR, MEDIA_DIR } from '../src/config.mjs';

import { seal, readKey, decrypt } from './backup-crypto.mjs';

const DB = 'airc.sqlite';
const MANIFEST = 'backup.json';
const KEEP = 14;
const PREFIX = /^snapshot-\d{4}-\d{2}-\d{2}T[\d-]{12}Z-[0-9a-f-]{36}$/;

const under = (parent, candidate) => {
  const relative = path.relative(parent, candidate);
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
};
const requireDirectory = value => {
  const real = fs.realpathSync.native(value);
  if (!fs.statSync(real).isDirectory()) throw new Error('expected a backup or media directory');
  return real;
};
const readManifest = root => JSON.parse(fs.readFileSync(path.join(root, MANIFEST), 'utf8'));

export function backupDatabase(source, dest) {
  if (fs.existsSync(dest)) throw new Error('database backup destination already exists');
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    db.prepare('VACUUM INTO ?').run(dest);
  } finally { db.close(); }
}

function validateDatabase(file, onMedia = () => {}) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare('PRAGMA quick_check').all().some(row => row.quick_check !== 'ok')) throw new Error('SQLite integrity check failed');
    for (const row of db.prepare('SELECT storage_path, thumb_path, size FROM attachments UNION ALL SELECT storage_path, NULL, size FROM channel_files').iterate()) {
      onMedia(row.storage_path, row.size);
      if (row.thumb_path) onMedia(row.thumb_path);
    }
  } finally { db.close(); }
}

export function verifySnapshot(root, keyFile = process.env.AIRC_BACKUP_KEY_FILE) {
  const manifest = readManifest(root);
  if (manifest.kind !== 'complete-local' || manifest.version !== 1) throw new Error('snapshot does not contain a complete local restore');
  const copiedMedia = requireDirectory(path.join(root, 'media'));
  if (manifest.encryptedConfig) decrypt(fs.readFileSync(path.join(root, 'env.backup.enc')), readKey(keyFile));
  else if (!fs.statSync(path.join(root, 'env.backup')).isFile()) throw new Error('runtime configuration backup is missing');
  let files = 0;
  validateDatabase(path.join(root, DB), (source, size) => {
    const origin = source && path.resolve(manifest.runtimeDir, source);
    const relative = origin && under(manifest.mediaDir, origin) ? path.relative(manifest.mediaDir, origin)
      : Object.hasOwn(manifest.mediaPathAliases || {}, source) ? manifest.mediaPathAliases[source] : null;
    if (!relative) throw new Error('media reference lies outside the configured media directory');
    const mirrored = path.resolve(copiedMedia, relative);
    if (!under(copiedMedia, mirrored)) throw new Error('media reference lies outside the backup media directory');
    const actual = fs.realpathSync.native(mirrored);
    const info = fs.statSync(actual);
    if (!under(copiedMedia, actual) || !info.isFile() || (size != null && info.size !== size))
      throw new Error('backup media reference is missing or incomplete');
    files++;
  });
  return { mediaReferences: files };
}

function staged(root, name, prepare) {
  const stage = fs.mkdtempSync(path.join(root, '.incomplete-'));
  const dest = path.join(root, name);
  try {
    prepare(stage);
    fs.renameSync(stage, dest);
    return dest;
  } catch (error) {
    fs.rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

function rotate(root, kind) {
  fs.readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && PREFIX.test(entry.name))
    .map(entry => entry.name)
    .filter(name => {
      try { return readManifest(path.join(root, name)).kind === kind; } catch { return false; }
    })
    .sort().reverse().slice(KEEP)
    .forEach(name => fs.rmSync(path.join(root, name), { recursive: true }));
}

export function runBackup({ dataDir, mediaDir, envFile, backupRoot, metadataRoot, keyFile = process.env.AIRC_BACKUP_KEY_FILE, copyMedia = fs.cpSync }) {
  const key = readKey(keyFile);
  const data = requireDirectory(dataDir);
  const media = path.resolve(mediaDir);
  const mediaPhysical = requireDirectory(media);
  fs.mkdirSync(backupRoot, { recursive: true });
  const localRoot = requireDirectory(backupRoot);
  if (under(mediaPhysical, localRoot) || under(data, localRoot)) throw new Error('backup destination must be outside the runtime data and media directories');

  let offRoot;
  if (metadataRoot) {
    fs.mkdirSync(metadataRoot, { recursive: true });
    offRoot = requireDirectory(metadataRoot);
    if (under(localRoot, offRoot) || under(offRoot, localRoot) || under(mediaPhysical, offRoot) || under(data, offRoot))
      throw new Error('metadata destination must be separate from runtime data and local backups');
  }
  const created = new Date().toISOString();
  const name = 'snapshot-' + created.replace(/[:.]/g, '-') + '-' + randomUUID();
  const manifest = { version: 1, kind: 'complete-local', encryptedConfig: true, created, runtimeDir: process.cwd(), dataDir: path.resolve(dataDir), mediaDir: media };
  const snapshot = staged(localRoot, name, stage => {
    backupDatabase(path.join(data, DB), path.join(stage, DB));
    seal(envFile, path.join(stage, 'env.backup.enc'), key);
    copyMedia(mediaPhysical, path.join(stage, 'media'), {
      recursive: true, errorOnExist: true, force: false,
      filter: source => {
        // Media is an owned tree. Do not follow or publish links into other data.
        if (fs.lstatSync(source).isSymbolicLink()) throw new Error('symbolic links are not supported in the backup media tree');
        return true;
      },
    });
    // On Windows, the service directory and the backup caller can spell the
    // same disk path differently (for example a short and a long directory
    // name). Record an alias only after proving physical containment, so the
    // backup can also be verified when the original drive is gone.
    const aliases = Object.create(null);
    validateDatabase(path.join(stage, DB), source => {
      const origin = source && path.resolve(manifest.runtimeDir, source);
      if (!origin) throw new Error('media reference is missing');
      if (under(media, origin)) return;
      const physical = fs.realpathSync.native(origin);
      if (!under(mediaPhysical, physical)) throw new Error('source media reference is outside the configured media directory');
      aliases[source] = path.relative(mediaPhysical, physical);
    });
    if (Object.keys(aliases).length) manifest.mediaPathAliases = aliases;
    fs.writeFileSync(path.join(stage, MANIFEST), JSON.stringify(manifest, null, 2) + '\n');
    verifySnapshot(stage, keyFile);
  });

  // Keep the existing DB/config-only off-box transfer; attachment data is never sent here.
  const metadata = offRoot && staged(offRoot, name, stage => {
    // Never stage an unencrypted database or configuration in the sync folder.
    seal(path.join(snapshot, DB), path.join(stage, DB + '.enc'), key);
    seal(envFile, path.join(stage, 'env.backup.enc'), key);
    fs.writeFileSync(path.join(stage, MANIFEST), JSON.stringify({ version: 1, kind: 'metadata-only', encrypted: true, created }, null, 2) + '\n');
  });
  rotate(localRoot, 'complete-local');
  if (metadata) rotate(offRoot, 'metadata-only');
  return { snapshot, metadata };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const [mode, ...args] = process.argv.slice(2);
    if (mode === 'snapshot' && args.length >= 2 && args.length <= 3) {
      const [backupRoot, envFile, metadataRoot] = args;
      const result = runBackup({ dataDir: DATA_DIR, mediaDir: MEDIA_DIR, backupRoot, envFile, metadataRoot });
      console.log('Complete local backup verified:', result.snapshot);
      if (result.metadata) console.warn('Off-box copy contains database and configuration only; it cannot restore attachments.');
    } else if (mode === 'verify' && [1, 2].includes(args.length)) {
      console.log('Complete local snapshot verified:', verifySnapshot(args[0], args[1]).mediaReferences, 'media references');
    } else if (mode && !args.length && !['snapshot', 'verify'].includes(mode)) {
      backupDatabase(path.join(DATA_DIR, DB), path.resolve(mode));
      console.log('Database backup written (no media or configuration).');
    } else throw new Error('usage: backup-db.mjs snapshot <root> <env-file> [metadata-root] | verify <snapshot> [key-file] | <dest.db>');
  } catch (error) {
    console.error('aiRC backup:', error.message);
    process.exitCode = 1;
  }
}
