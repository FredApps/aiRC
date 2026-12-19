// Exercise the served chat script with deterministic fetch and SSE delivery.
import vm from 'node:vm';

export async function checkChatBrowser(html, assert) {
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(match => match[1]).find(code => code.includes('new EventSource('));
  assert(script, 'found the inline browser chat script');

  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { innerHTML: '', textContent: '', value: '', addEventListener() {}, focus() {} });
    return elements.get(id);
  };
  const buttons = ['board', 'general'].map(id => ({ dataset: { id } }));
  const pending = [];
  const listeners = {};
  let refreshHistory, waitForHistory = false, topic = '', acceptTopic = true;
  const response = (data, ok = true) => ({ ok, json: async () => data });
  const row = (id, conversation_id, body) => ({
    id, conversation_id, body, created_at: '2026-01-01T00:00:00Z',
    sender: { handle: 'fred', display_name: 'Fred' },
  });
  const context = vm.createContext({
    document: { getElementById: element, querySelectorAll: () => buttons },
    window: {},
    location: { search: '' },
    URLSearchParams,
    EventSource: class { addEventListener(kind, fn) { listeners[kind] = fn; } },
    setInterval: fn => { refreshHistory = fn; },
    fetch: async (url, options) => {
      const route = new URL(url, 'http://localhost').pathname;
      if (route === '/airc/api/me') return response({ member: { display_name: 'Fred' } });
      if (route === '/airc/api/conversations') return response({ conversations: [
        { id: 'board', kind: 'board', name: 'board' },
        { id: 'general', kind: 'room', name: 'general', topic },
      ] });
      if (route === '/airc/api/conversations/general/topic') {
        if (acceptTopic) topic = JSON.parse(options.body).topic;
        return response({}, acceptTopic);
      }
      if (route.endsWith('/messages')) {
        const room = route.split('/').at(-2);
        if (!waitForHistory) return response({ messages: [], stream_cursor: 0 });
        return new Promise(resolve => pending.push({ room, resolve }));
      }
      throw new Error('Unexpected chat request: ' + route);
    },
  });
  new vm.Script(script).runInContext(context);
  await new Promise(resolve => setImmediate(resolve));
  assert(typeof refreshHistory === 'function' && listeners.message, 'chat fixture installs its browser event handlers');

  waitForHistory = true;
  const first = buttons[0].onclick();
  const second = buttons[1].onclick();
  assert(pending[0]?.room === 'board' && pending[1]?.room === 'general', 'two room histories overlap');
  pending[1].resolve(response({ messages: [row(20, 'general', 'Current room history')] }));
  await second;
  pending[0].resolve(response({ messages: [row(10, 'board', 'Old room history')] }));
  await first;
  assert(element('log').innerHTML.includes('Current room history') && !element('log').innerHTML.includes('Old room history'),
    'stale history cannot replace the currently selected room');

  const running = refreshHistory();
  listeners.message({ data: JSON.stringify(row(21, 'general', 'Live while refreshing')) });
  pending[2].resolve(response({ messages: [row(20, 'general', 'Current room history')] }));
  await running;
  assert(element('log').innerHTML.includes('Current room history') &&
    element('log').innerHTML.split('Live while refreshing').length === 2,
    'history refresh retains a live message exactly once');

  element('box').value = '/topic Project check-in';
  await vm.runInContext('send()', context);
  assert(element('topic').textContent.includes('Project check-in') && element('log').innerHTML.includes('topic set'),
    'successful topic change updates the visible room heading');

  acceptTopic = false;
  element('box').value = '/topic Not accepted';
  await vm.runInContext('send()', context);
  assert(element('topic').textContent.includes('Project check-in') && element('log').innerHTML.includes('topic not changed') &&
    element('log').innerHTML.split('topic set').length === 2, 'rejected topic change reports failure and keeps the previous heading');
}
