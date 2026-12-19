import assert from 'node:assert/strict';
import { test } from 'node:test';
import { proofBase, proofConnectionId } from './live-proof-guard.mjs';

test('proof needs explicit disposable loopback target before any operation', () => {
  assert.throws(() => proofBase({}));
  assert.throws(() => proofBase({ AIRC_BASE: 'http://127.0.0.1:3097/airc' }));
  for (const url of ['https://example.test/airc', 'http://localhost/airc',
    'http://localhost:3097/other', 'http://user@localhost:3097/airc', 'http://localhost:3097/airc?x=y']) {
    assert.throws(() => proofBase({ AIRC_PROOF_DISPOSABLE: '1', AIRC_BASE: url }));
  }
  assert.equal(proofBase({ AIRC_PROOF_DISPOSABLE: '1', AIRC_BASE: 'http://127.0.0.1:3097/airc/' }),
    'http://127.0.0.1:3097/airc');
});

test('only selects a unique connection created for this proof', () => {
  const own = { id: 'proof', client_id: 'client', member_id: 'member', client_name: 'fixture' };
  const before = new Set(['old']);
  const existing = { ...own, id: 'old' };
  const unrelated = { ...own, id: 'other', client_id: 'other-client' };
  assert.equal(proofConnectionId([unrelated, existing, own], before, 'client', 'member', 'fixture'), 'proof');
  assert.throws(() => proofConnectionId([unrelated, existing], before, 'client', 'member', 'fixture'));
  assert.throws(() => proofConnectionId([own, { ...own, id: 'duplicate' }], before, 'client', 'member', 'fixture'));
  assert.throws(() => proofConnectionId([{ ...own, revoked: 1 }], before, 'client', 'member', 'fixture'));
});
