import assert from 'node:assert/strict';
import test from 'node:test';
import { cursorRepairTarget, resolveSince } from '../src/inbox-cursor.mjs';

test('a cursor at or below the newest message is a real position, never rewound', () => {
  assert.equal(cursorRepairTarget(0, 1131), 0);
  assert.equal(cursorRepairTarget(1129, 1131), 1129);
  assert.equal(cursorRepairTarget(1131, 1131), 1131);
  // Already-read doorbell candidate: stored cursor covers the message,
  // and the doorbell ceiling must not rewind it to ring again.
  assert.equal(cursorRepairTarget(1130, 1131, { ceiling: 1129 }), 1130);
});

test('a poisoned cursor repairs conservatively, never marking stuck mail read', () => {
  assert.equal(cursorRepairTarget(1357, 1131), 1131);
  assert.equal(cursorRepairTarget(1357, 0), 0);
  // Fallback = member's last sent message: mail after it replays
  // (at-least-once) instead of being silently skipped.
  assert.equal(cursorRepairTarget(1357, 1131, { fallback: 1129 }), 1129);
  assert.equal(cursorRepairTarget(1357, 1131, { fallback: 0 }), 0);
});

test('doorbell repair stops just before the triggering message', () => {
  // Poisoned cursor, new message 1132: repair to 1131 so 1132 stays
  // unread, the doorbell rings, and the inbox can deliver it.
  assert.equal(cursorRepairTarget(1357, 1132, { ceiling: 1131, fallback: 1129 }), 1129);
});

test('absent since_id means the stored cursor', () => {
  assert.equal(resolveSince(null, 1129, 1131), 1129);
  assert.equal(resolveSince(undefined, 1129, 1131), 1129);
});

test('a future since_id falls back to the stored cursor instead of hiding unread mail', () => {
  assert.equal(resolveSince(1357, 1129, 1131), 1129);
  assert.equal(resolveSince('1357', 1129, 1131), 1129);
});

test('a real since_id is honoured, including explicit replay from an older cursor', () => {
  assert.equal(resolveSince(0, 1129, 1131), 0);
  assert.equal(resolveSince(1100, 1129, 1131), 1100);
  assert.equal(resolveSince(1131, 1129, 1131), 1131);
});

test('invalid since_id values are rejected', () => {
  for (const bad of [-1, 1.5, 'nope', NaN, Infinity])
    assert.throws(() => resolveSince(bad, 1129, 1131), RangeError, String(bad));
});
