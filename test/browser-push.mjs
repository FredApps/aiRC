import test from 'node:test';
import assert from 'node:assert/strict';
import { enableBrowserPush, pushChatPath, openPushChat } from '../src/browser-push.mjs';

test('push setup waits for saved subscription and reuses it after a server failure', async () => {
  let subscription, subscriptions = 0, saves = 0;
  const reg = { pushManager: {
    async getSubscription() { return subscription; },
    async subscribe() { subscriptions++; return subscription = { endpoint: 'https://example.invalid/push' }; },
  }};
  const opts = {
    serviceWorker: { register: async () => reg, ready: Promise.resolve(reg) },
    requestPermission: async () => 'granted', decode: atob,
    async request(path, options) {
      if (path.endsWith('/vapid')) return { ok: true, json: async () => ({ public_key: 'AA' }) };
      assert.equal(JSON.parse(options.body).endpoint, subscription.endpoint);
      if (++saves === 1) return { ok: false, status: 401 };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  };
  await assert.rejects(enableBrowserPush(opts), /did not save/);
  await enableBrowserPush(opts);
  assert.equal(subscriptions, 1);
  assert.equal(saves, 2);
});

test('push click awaits navigation in an existing chat or opens the destination', async () => {
  const calls = [];
  const origin = 'https://example.invalid';
  const existing = { url: origin + '/airc/chat?c=board', async navigate(url) {
    calls.push(['navigate', url]); return { async focus() { calls.push(['focus']); } };
  }};
  const clientApi = { matchAll: async () => [existing], async openWindow(url) { calls.push(['open', url]); } };
  await openPushChat(clientApi, pushChatPath('room one'), origin);
  clientApi.matchAll = async () => [];
  await openPushChat(clientApi, pushChatPath('dm_two'), origin);
  assert.deepEqual(calls, [
    ['navigate', origin + '/airc/chat?c=room%20one'], ['focus'], ['open', origin + '/airc/chat?c=dm_two'],
  ]);
});
