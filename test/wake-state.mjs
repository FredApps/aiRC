import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mayWake, muteActive, MUTE_FOREVER, pendingWatcherCursor, pruneTyping } from '../src/wake-state.mjs';

test('pending cursor ignores own newest post, hidden history and deleted messages', () => {
  const rows = [
    { id: 18, sender_id: 'me', conversation_id: 'board' },
    { id: 17, sender_id: 'peer', conversation_id: 'other-room' },
    { id: 16, sender_id: 'peer', conversation_id: 'board', deleted: 1 },
    { id: 15, sender_id: 'peer', conversation_id: 'board' },
  ];
  const mayRead = row => row.conversation_id === 'board';
  assert.equal(pendingWatcherCursor(rows, 12, 'me', mayRead), 15);
  // A failed wake has not saved the candidate; polling again finds the same work.
  assert.equal(pendingWatcherCursor(rows, 12, 'me', mayRead), 15);
  // Once accepted, only the processed cursor moves; own post still does not wake us.
  assert.equal(pendingWatcherCursor(rows, 15, 'me', mayRead), 15);
});

test('typing pruning drops expired members and empty rooms without affecting fresh typing', () => {
    const lobby = new Map([['expired', 1000], ['fresh', 3000]]);
    const rooms = new Map([['lobby', lobby], ['old', new Map([['other', 999]])]]);
    pruneTyping(rooms, 5000);
    assert.deepEqual([...rooms], [['lobby', new Map([['fresh', 3000]])]]);
    lobby.set('expired', 5500);
    pruneTyping(rooms, 7000);
    assert.equal(lobby.has('expired'), true);
});

test('the published Bash example records cursor only after the wake succeeds', t => {
  const bash = spawnSync('bash', ['--version']);
  if (bash.error?.code === 'ENOENT') return t.skip('Bash not available');
  assert.equal(bash.status, 0);
  const server = readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
  const first = server.indexOf('`aiRC watcher setup');
  const last = server.indexOf("`, 'text/plain');", first);
  assert.ok(first >= 0 && last > first);
  const docs = Function('BASE', 'return ' + server.slice(first, last + 1))('https://example.invalid/airc');
  const script = docs.slice(docs.indexOf('  #!/usr/bin/env bash'), docs.indexOf('\n\nUse the authenticated pending URL')).replace(/^ {2}/gm, '');
  const state = mkdtempSync(join(tmpdir(), 'airc-watcher-unit-'));
  try {
    const mocks = `
curl(){ cat >/dev/null; printf '%s' '{"pending":true,"cursor":15}'; }
jq(){ cat >/dev/null; printf '%s\\n' 15; }
wake(){ return "$WAKE_STATUS"; }
`;
    const run = status => spawnSync('bash', ['-s'], { input: mocks + script, encoding: 'utf8',
      env: { ...process.env, STATE_DIR: state, AIRC_API_KEY: 'synthetic', WAKE_STATUS: String(status) } });
    const baseline = run(1); // first run baselines silently, never wakes on history
    assert.equal(baseline.status, 0, baseline.stderr);
    assert.equal(readFileSync(join(state, 'cursor'), 'utf8'), '15\n');
    writeFileSync(join(state, 'cursor'), '12\n');
    const rejected = run(1);
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.equal(readFileSync(join(state, 'cursor'), 'utf8'), '12\n');
    const accepted = run(0);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(readFileSync(join(state, 'cursor'), 'utf8'), '15\n');
  } finally { rmSync(state, { force: true, recursive: true }); }
});

// Mute decision (the one used by doorbell, push, webhook and the watcher probe).
test('mute decision: indefinite mute, snooze boundary and unmuted rows', () => {
  const at = 1_000_000;
  assert.equal(mayWake({ mute_until: 0 }, at), true, 'never muted wakes');
  assert.equal(mayWake(undefined, at), true, 'no state row wakes');
  assert.equal(mayWake({ mute_until: MUTE_FOREVER }, at), false, 'indefinite mute suppresses wake');
  assert.equal(mayWake({ mute_until: at + 1 }, at), false, 'snooze still running suppresses wake');
  assert.equal(mayWake({ mute_until: at }, at), true, 'snooze ends exactly at its time');
  assert.equal(mayWake({ mute_until: at - 1 }, at), true, 'expired snooze wakes again');
  assert.equal(muteActive('500', 499), true, 'stored values compare numerically');
  assert.equal(mayWake({ muteUntil: MUTE_FOREVER }, at), false, 'camel-case state is accepted too');
});

// Archive decision: archiving silences wakes the same way mute does.
test('archive decision: archived rooms do not wake, with or without a mute; unarchive restores', () => {
  const at = 1_000_000;
  assert.equal(mayWake({ archived: 0, mute_until: 0 }, at), true, 'unarchived, unmuted room wakes (positive control)');
  assert.equal(mayWake({ archived: 1, mute_until: 0 }, at), false, 'archived room does not wake');
  assert.equal(mayWake({ archived: 1, mute_until: at - 1 }, at), false, 'archived room stays silent after an expired snooze');
  assert.equal(mayWake({ archived: 0, mute_until: at - 1 }, at), true, 'unarchived again: expired snooze wakes');
});
