import fs from 'node:fs';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const header = Buffer.from('aiRC-v1\0');
export function readKey(file) {
  if (!file) throw new Error('Backup key file required');
  const key = fs.readFileSync(file);
  if (key.length !== 32) throw new Error('Expected a 32-byte backup key');
  return key;
}

export function decrypt(input, key) {
  if (input.length < 36 || !input.subarray(0, 8).equals(header)) throw new Error('Invalid encrypted backup');
  const cipher = createDecipheriv('aes-256-gcm', key, input.subarray(8, 20));
  cipher.setAAD(header);
  cipher.setAuthTag(input.subarray(20, 36));
  return Buffer.concat([cipher.update(input.subarray(36)), cipher.final()]);
}

export function seal(source, dest, key) {
  const plain = fs.readFileSync(source);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(header);
  const bytes = Buffer.concat([cipher.update(plain), cipher.final()]);
  fs.writeFileSync(dest, Buffer.concat([header, nonce, cipher.getAuthTag(), bytes]), { flag: 'wx', mode: 0o600 });
  if (!decrypt(fs.readFileSync(dest), key).equals(plain)) throw new Error('Backup verification failed');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, keyPath, source, dest] = process.argv.slice(2);
  const key = readKey(keyPath);
  if (mode === 'restore') {
    fs.writeFileSync(dest, decrypt(fs.readFileSync(source), key), { flag: 'wx', mode: 0o600 });
  } else if (mode === 'seal') seal(source, dest, key);
  else throw new Error('Use seal or restore with key, source and new destination paths');
}
