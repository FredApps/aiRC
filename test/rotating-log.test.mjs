import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRotatingLog } from '../scripts/rotating-log.mjs';

test('rotates while running, preserves order and keeps bounded bytes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-log-fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'test.log');
  const write = createRotatingLog(file, { maxBytes: 4, generations: 2 });
  for (const chunk of ['1234567890abc', 'defg']) write(chunk);
  const read = name => fs.readFileSync(path.join(dir, name), 'utf8');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['test.log', 'test.log.1', 'test.log.2']);
  assert.deepEqual(['test.log.2', 'test.log.1', 'test.log'].map(read), ['90ab', 'cdef', 'g']);
});

test('an existing oversized log keeps only its bounded tail', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-log-fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'test.log');
  fs.writeFileSync(file, 'old123456789');
  createRotatingLog(file, { maxBytes: 4, generations: 2 })('new');
  assert.equal(fs.readFileSync(file + '.1', 'utf8'), '6789');
  assert.equal(fs.readFileSync(file, 'utf8'), 'new');
});
