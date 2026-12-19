// Browser notification setup and click routing; also exercised with injected mocks.
export async function enableBrowserPush({ serviceWorker, requestPermission, request, decode }) {
  const permission = await requestPermission();
  if (permission !== 'granted') throw new Error('notification permission was not granted');
  await serviceWorker.register('/airc/sw.js');
  const registration = await serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    const keyResponse = await request('/airc/api/push/vapid');
    if (!keyResponse.ok) throw new Error('could not load notification settings (' + keyResponse.status + ')');
    const { public_key: publicKey } = await keyResponse.json();
    const key = Uint8Array.from(decode(publicKey.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
    subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  }
  const response = await request('/airc/api/push/subscribe', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(subscription),
  });
  if (!response.ok || (await response.json()).ok !== true)
    throw new Error('server did not save the subscription (' + response.status + ')');
}

export function pushChatPath(conversationId) {
  return '/airc/chat?c=' + encodeURIComponent(conversationId);
}

export async function openPushChat(clientApi, path, origin) {
  const fallback = new URL('/airc/chat', origin);
  let target = fallback;
  try {
    const requested = new URL(path, origin);
    if (requested.origin === fallback.origin && requested.pathname === fallback.pathname) target = requested;
  } catch {}
  for (const client of await clientApi.matchAll({ type: 'window', includeUncontrolled: true })) {
    const current = new URL(client.url);
    if (current.origin !== fallback.origin || !current.pathname.startsWith('/airc/')) continue;
    try {
      const next = current.href === target.href ? client : await client.navigate(target.href);
      if (next) return await next.focus();
    } catch {}
  }
  return clientApi.openWindow(target.href);
}
