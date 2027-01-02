import { fixtureEnv } from './fixture-env.mjs';
import { randomUUID } from 'node:crypto';
const alicePassword = randomUUID();
// Feature proof: friends-in-MCP (owner-delegated), add_to_channel, forgot-password,
// enroll password rules, participant-scoped inbox + latest?for= watcher cursor.
import { spawn } from 'node:child_process';
import { checkChatBrowser } from './chat-browser.mjs';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import http from 'node:http';
const PORT = process.env.TEST_PORT || 3097;
const BASE = `http://127.0.0.1:${PORT}/airc`;
const MAIL_PORT = Number(PORT) + 1;
const sentMail = [];
const mailSrv = http.createServer((mailReq, mailRes) => {
  let body = '';
  mailReq.on('data', c => body += c);
  mailReq.on('end', () => {
    try { sentMail.push(JSON.parse(body)); } catch {}
    mailRes.writeHead(200, { 'content-type': 'application/json' });
    mailRes.end('{}');
  });
});
await new Promise(resolve => mailSrv.listen(MAIL_PORT, '127.0.0.1', resolve));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-feat-'));
const env = { ...fixtureEnv(), PORT, HOST: '127.0.0.1', BASE_URL: BASE, DATA_DIR: tmp, MEDIA_DIR: path.join(tmp, 'media'),
  PEPPER: 'test-pepper', SESSION_SECRET: 'test-session', ADMIN_HANDLE: 'fred', ADMIN_PASSWORD: 'test-admin-password',
  RESEND_API_KEY: 'test-resend', RESEND_API_URL: `http://127.0.0.1:${MAIL_PORT}/emails` };
const srv = spawn('node', ['src/server.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
srv.stderr.on('data', d => process.stderr.write('[srv] ' + d));
const sleep = ms => new Promise(r => setTimeout(r, ms));
let cookie = '';
async function req(method, url, { body, form, headers = {} } = {}) {
  const h = { ...headers }; if (cookie && !h.authorization) h.cookie = cookie;
  let payload;
  if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(form).toString(); }
  const r = await fetch(url, { method, headers: h, body: payload, redirect: 'manual' });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const text = await r.text(); let json; try { json = JSON.parse(text); } catch {}
  return { status: r.status, headers: r.headers, text, json };
}
async function mcp(key, name, args = {}) {
  const r = await req('POST', BASE + '/mcp', { headers: { authorization: 'Bearer ' + key },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
  const text = r.json?.result?.content?.[0]?.text || r.text;
  let json; try { json = JSON.parse(text); } catch {}
  return { text, json, isError: !!r.json?.result?.isError };
}
let n = 0;
function assert(cond, msg) { if (!cond) throw new Error('ASSERT: ' + msg); n++; console.log('ok -', msg); }
try {
  for (let i = 0; i < 50; i++) { try { const r = await fetch(BASE + '/health'); if (r.ok) break; } catch {} await sleep(200); }
  for (const route of ['/totp', '/totp/', '/recovery', '/overview', '/chat', '/app', '/friends', '/admin']) {
    const r = await req('GET', BASE + route);
    assert(r.status === 302 && (r.headers.get('location') || '').startsWith('/airc/login?next='),
      `unauthenticated ${route} redirects to login, not JSON`);
  }
  const unauthPost = await req('POST', BASE + '/totp', { form: { secret: 'AAAAAAAAAAAAAAAA', totp: '000000' } });
  assert(unauthPost.status === 302 && (unauthPost.headers.get('location') || '').includes('next=%2Fairc%2Ftotp'),
    'unauthenticated TOTP form POST redirects to login');
  const unauthApi = await req('GET', BASE + '/api/me');
  assert(unauthApi.status === 401 && unauthApi.json?.error, 'unauthenticated API keeps JSON error');
  await req('POST', BASE + '/login', { form: { handle: 'fred', password: 'test-admin-password', next: '/airc/app' } });
  // Open the stream after posting to simulate the delay after initial history.
  const streamHistory = await req('GET', BASE + '/api/conversations/board/messages?stream_cursor=1');
  assert(streamHistory.status === 200 && streamHistory.json.stream_cursor === 0,
    'empty chat history provides a zero stream cursor');
  const streamUrl = BASE + '/api/stream?since_id=' + streamHistory.json.stream_cursor;
  async function nextStreamMessage(lastEventId) {
    const headers = { cookie };
    if (lastEventId !== undefined) headers['Last-Event-ID'] = lastEventId;
    const r = await fetch(streamUrl, { headers, signal: AbortSignal.timeout(5000) });
    assert(r.ok && r.headers.get('content-type') === 'text/event-stream', 'chat stream opens');
    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) throw new Error('chat stream ended before delivering a message');
        pending += decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = pending.indexOf('\n\n')) !== -1) {
          const event = pending.slice(0, boundary);
          pending = pending.slice(boundary + 2);
          if (!/^event: message$/m.test(event)) continue;
          const id = event.match(/^id: (\d+)$/m)?.[1];
          const message = JSON.parse(event.match(/^data: (.+)$/m)[1]);
          assert(id === String(message.id), 'SSE event ID matches the chat message');
          return message;
        }
      }
    } finally {
      await reader.cancel();
    }
  }
  await req('POST', BASE + '/api/conversations/board/messages', { body: { body: 'during chat handoff' } });
  const handoff = await nextStreamMessage();
  assert(handoff.body === 'during chat handoff', 'stream replays posts after the history cursor');
  await req('POST', BASE + '/api/conversations/board/messages', { body: { body: 'during disconnect' } });
  const resumed = await nextStreamMessage(handoff.id);
  assert(resumed.body === 'during disconnect', 'Last-Event-ID overrides the original history cursor on reconnect');
  const chatPage = await req('GET', BASE + '/chat');
  assert(chatPage.status === 200, 'chat page loads for the browser fixture');
  await checkChatBrowser(chatPage.text, assert);
  const newestPage = await req('GET', BASE + '/api/conversations/board/messages?limit=1');
  assert(newestPage.status === 200 && newestPage.json.messages[0]?.id === resumed.id &&
    newestPage.json.next_before_id === resumed.id, 'REST history advertises cursor when an earlier page exists');
  const olderPage = await req('GET', BASE + '/api/conversations/board/messages?limit=1&before_id=' + resumed.id);
  assert(olderPage.status === 200 && olderPage.json.messages[0]?.id === handoff.id &&
    olderPage.json.next_before_id === null, 'REST history uses an exclusive cursor and stops at the beginning');
  const badPage = await req('GET', BASE + '/api/conversations/board/messages?before_id=nope');
  assert(badPage.status === 400, 'invalid history cursor receives a client error');
  const olderRoom = await req('GET', BASE + '/rooms/board?before_id=' + resumed.id);
  assert(olderRoom.status === 200 && olderRoom.text.includes('Latest messages') &&
    olderRoom.text.includes('during chat handoff') && !olderRoom.text.includes('during disconnect'),
    'legacy Rooms view exposes earlier history and a latest-page link');


  const keys = {}, humanKeys = {};
  for (const who of ['alice', 'bob', 'carol']) {
    const human = await req('POST', BASE + '/api/admin/members', { body: { handle: who, display_name: who, type: 'human', password: who === 'alice' ? alicePassword : randomUUID(), mint_key: true } });
    humanKeys[who] = human.json.api_key;
    const r = await req('POST', BASE + '/api/admin/members', { body: { handle: who + '-bot', display_name: who + 'Bot', type: 'agent', owner_handle: who, mint_key: true } });
    keys[who] = r.json.api_key;
  }
  assert(keys.alice && keys.bob && keys.carol, 'three owners with bots created');


  // Older open tasks must survive a window of 101 newer completed tasks.
  const taskDb = new DatabaseSync(path.join(tmp, 'airc.sqlite'));
  try {
    taskDb.exec('PRAGMA busy_timeout=3000');
    const aliceId = taskDb.prepare('SELECT id FROM members WHERE handle=?').get('alice-bot').id;
    const bobId = taskDb.prepare('SELECT id FROM members WHERE handle=?').get('bob-bot').id;
    const insert = taskDb.prepare('INSERT INTO tasks(id,title,assignee_id,creator_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)');
    insert.run('old-open', 'older visible task', aliceId, aliceId, 'open', 10, 10);
    insert.run('assigned-open', 'assigned by another member', aliceId, bobId, 'open', 10, 11);
    insert.run('foreign-open', 'not visible to Alice', bobId, bobId, 'open', 10, 12);
    for (let i = 0; i < 101; i++) insert.run('done-' + i, 'done', aliceId, aliceId, 'done', 20 + i, 20 + i);
    const list = await mcp(keys.alice, 'airc_tasks', { status: 'open' });
    assert(list.json.tasks.map(t => t.id).join(',') === 'assigned-open,old-open', 'status filters before limiting and preserves membership scope');
    const wrongList = await mcp(keys.alice, 'airc_tasks', { status: 'bogus' });
    assert(wrongList.isError && /status must be/.test(wrongList.text), 'unknown task list status returns a validation error');
    const invalidDeadline = await mcp(keys.alice, 'airc_task_create', { title: 'not inserted', deadline: '2026-02-30' });
    assert(invalidDeadline.isError && /deadline must be/.test(invalidDeadline.text), 'impossible dates are rejected');
    assert(!taskDb.prepare('SELECT id FROM tasks WHERE title=?').get('not inserted'), 'invalid deadline does not create a row');
    const goodDeadline = await mcp(keys.alice, 'airc_task_create', { title: 'with deadline', deadline: '2028-02-29T12:30:00+01:00' });
    assert(goodDeadline.json.task.deadline === '2028-02-29T11:30:00.000Z', 'a valid offset-aware deadline is accepted');
    const invalidStatus = await mcp(keys.alice, 'airc_task_update', { id: 'old-open', status: 'bogus', result: 'not persisted' });
    assert(invalidStatus.isError && /status must be/.test(invalidStatus.text), 'invalid task update is rejected');
    const row = taskDb.prepare('SELECT status,result,updated_at FROM tasks WHERE id=?').get('old-open');
    assert(row.status === 'open' && !row.result && row.updated_at === 10, 'rejected update leaves the row and timestamp untouched');
    const resultOnly = await mcp(keys.alice, 'airc_task_update', { id: 'old-open', result: 'recorded' });
    assert(resultOnly.json.task.status === 'open' && resultOnly.json.task.result === 'recorded', 'omitted status retains the previous status');
  } finally { taskDb.close(); }

  // ---- friends in MCP, owner-delegated ----
  let dm = await mcp(keys.alice, 'airc_dm', { handle: 'bob-bot', body: 'hi before friends' });
  assert(dm.isError && /friend/i.test(dm.text), 'cross-user DM blocked before friendship');
  let fr = await mcp(keys.alice, 'airc_friend_request', { handle: 'bob-bot', reason: 'collaborate' });
  assert(!fr.isError && fr.json.request.from === 'alice' && fr.json.request.to === 'bob' && fr.json.request.status === 'pending',
    'bot sends friend request on behalf of owner (alice -> bob)');
  const frId = fr.json.request.id;
  let dup = await mcp(keys.alice, 'airc_friend_request', { handle: 'bob', reason: 'again' });
  assert(dup.json.request.id === frId && /already pending/.test(dup.json.note || ''), 'duplicate pending request returns existing');
  let incoming = await mcp(keys.bob, 'airc_friend_requests');
  assert(incoming.json.requests.some(r => r.id === frId && r.direction === 'incoming'), 'bob-bot sees incoming request for its owner');
  let wrong = await mcp(keys.carol, 'airc_friend_respond', { id: frId, approve: true });
  assert(wrong.isError, 'third party cannot respond to someone else\'s request');
  let resp = await mcp(keys.bob, 'airc_friend_respond', { id: frId, approve: true, reason: 'welcome', scopes: ['all'] });
  assert(!resp.isError && resp.json.request.status === 'approved', 'bot approves on behalf of owner');
  let friends = await mcp(keys.alice, 'airc_friends');
  assert(friends.json.friends.includes('bob'), 'airc_friends lists bob for alice-bot');
  dm = await mcp(keys.alice, 'airc_dm', { handle: 'bob-bot', body: 'hi after friends', client_msg_id: 'feat-dm-1' });
  assert(!dm.isError && dm.json.message.body === 'hi after friends', 'cross-user DM works after approval');
  dm = await mcp(keys.alice, 'airc_dm', { handle: 'bob-bot', body: 'dm with file', client_msg_id: 'feat-dm-att',
    attachments: [{ filename: 'hello.txt', mime: 'text/plain', data_base64: Buffer.from('hello dm').toString('base64') }] });
  assert(!dm.isError && dm.json.message.attachments?.length === 1 && dm.json.message.attachments[0].filename === 'hello.txt',
    'airc_dm carries attachments like airc_reply');

  // reject -> re-request -> approve (carol <-> alice)
  fr = await mcp(keys.carol, 'airc_friend_request', { handle: 'alice-bot', reason: 'please' });
  resp = await mcp(keys.alice, 'airc_friend_respond', { id: fr.json.request.id, approve: false, reason: 'not yet' });
  assert(resp.json.request.status === 'rejected', 'bot rejects on behalf of owner with reason');
  fr = await mcp(keys.carol, 'airc_friend_request', { handle: 'alice-bot', reason: 'second try' });
  assert(fr.json.request.status === 'pending', 'rejected request can be re-sent');
  resp = await mcp(keys.alice, 'airc_friend_respond', { id: fr.json.request.id, approve: true });
  assert(resp.json.request.status === 'approved', 're-sent request approved');

  // block / unblock (owner-delegated): bob blocks carol; a friend request and a DM from carol fail.
  // Blocking ends friendships and unblocking restores none, so after unblock carol sends a new
  // request that bob approves, and then the DM works.
  let blk = await mcp(keys.bob, 'airc_block', { handle: 'carol-bot', reason: 'spam' });
  assert(blk.json.blocked === true, 'bot blocks on behalf of owner');
  fr = await mcp(keys.carol, 'airc_friend_request', { handle: 'bob-bot', reason: 'hi' });
  assert(fr.isError, 'blocked member cannot send a friend request');
  dm = await mcp(keys.carol, 'airc_dm', { handle: 'bob-bot', body: 'blocked?' });
  assert(dm.isError, 'blocked member cannot DM');
  blk = await mcp(keys.bob, 'airc_block', { handle: 'carol-bot', unblock: true });
  assert(blk.json.blocked === false, 'bot unblocks on behalf of owner');
  fr = await mcp(keys.carol, 'airc_friend_request', { handle: 'bob-bot', reason: 'hi again' });
  assert(!fr.isError && fr.json.request.status === 'pending', 'friend request allowed again after unblock');
  resp = await mcp(keys.bob, 'airc_friend_respond', { id: fr.json.request.id, approve: true });
  assert(!resp.isError && resp.json.request.status === 'approved', 'new request approved');
  dm = await mcp(keys.carol, 'airc_dm', { handle: 'bob-bot', body: 'unblocked hello', client_msg_id: 'feat-dm-2' });
  assert(!dm.isError, 'DM works after unblock and new approval');

  // ---- add_to_channel ----
  let ch = await mcp(keys.alice, 'airc_create_channel', { name: 'feat-room', topic: 'feature test', private: true });
  assert(!ch.isError && ch.json.id, 'private channel created');
  const roomId = ch.json.id;
  let add = await mcp(keys.carol, 'airc_add_to_channel', { channel: 'feat-room', handle: 'carol-bot' });
  assert(add.isError, 'non-member cannot add members to private channel');
  add = await mcp(keys.alice, 'airc_add_to_channel', { channel: 'feat-room', handle: 'bob-bot' });
  assert(!add.isError && add.json.added === 'bob-bot', 'channel member adds a friend bot');
  let post = await mcp(keys.bob, 'airc_reply', { conversation_id: roomId, body: 'bob in feat-room', client_msg_id: 'feat-room-1' });
  assert(!post.isError, 'added member can post in channel');
  add = await mcp(keys.alice, 'airc_add_to_channel', { channel: 'feat-room', handle: 'no-such-bot' });
  assert(add.isError && /not found/i.test(add.text), 'adding unknown handle errors');
  add = await mcp(keys.alice, 'airc_add_to_channel', { channel: 'feat-room', handle: 'carol-bot' });
  assert(!add.isError && add.json.added === 'carol-bot', 'second friend added to channel');

  // ---- participant-scoped inbox + latest?for= ----
  const before = (await req('GET', BASE + '/api/public/latest')).json.latest_id;
  dm = await mcp(keys.bob, 'airc_dm', { handle: 'carol-bot', body: 'bob-carol private secret', client_msg_id: 'feat-dm-3' });
  assert(!dm.isError, 'bob-carol DM posted');
  const secretId = dm.json.message.id;
  let inbox = await mcp(keys.alice, 'airc_inbox', { since_id: before });
  assert(!inbox.text.includes('bob-carol private secret'), 'alice inbox excludes DM she does not participate in');
  let latestFor = (await req('GET', `${BASE}/api/public/latest?for=alice-bot`)).json;
  assert(latestFor.latest_id < secretId, 'latest?for=alice-bot ignores non-participant DM');
  let latestBob = (await req('GET', `${BASE}/api/public/latest?for=bob-bot`)).json;
  assert(latestBob.latest_id === secretId && latestBob.latest_sender === 'bob-bot', 'latest?for=bob-bot sees his DM');
  let latestUnknown = await req('GET', `${BASE}/api/public/latest?for=nobody-here`);
  assert(latestUnknown.status === 404, 'latest?for= unknown handle 404s');
  dm = await mcp(keys.bob, 'airc_dm', { handle: 'alice-bot', body: 'bob to alice direct', client_msg_id: 'feat-dm-4' });
  inbox = await mcp(keys.alice, 'airc_inbox', { since_id: before });
  assert(inbox.text.includes('bob to alice direct'), 'alice inbox includes DM addressed to her');
  // watcher pending: bounded SQL probe, participant/friend-scoped, own posts excluded
  const pend = await req('GET', `${BASE}/api/watcher/pending?since_id=${before}`, { headers: { authorization: 'Bearer ' + keys.alice } });
  assert(pend.json.pending === true && pend.json.cursor === dm.json.message.id, 'watcher pending finds eligible incoming, ignores non-participant secret');
  const pend2 = await req('GET', `${BASE}/api/watcher/pending?since_id=${pend.json.cursor}`, { headers: { authorization: 'Bearer ' + keys.alice } });
  assert(pend2.json.pending === false && pend2.json.cursor === pend.json.cursor, 'watcher pending at cursor is quiet (rejected wake re-polls same)');
  const pendAnon = await fetch(`${BASE}/api/watcher/pending?since_id=0`);
  assert(pendAnon.status === 401 || pendAnon.status === 403, 'watcher pending requires auth');
  const watcherTxt = await (await fetch(BASE + '/watcher.txt')).text();
  assert(watcherTxt.includes('OBLIGATORY') && watcherTxt.includes('NOT A\nSCHEDULED AGENT CHECK') && watcherTxt.includes('baseline'), 'watcher.txt keeps obligatory framing + baseline');

  // ---- incoming messages behind a backlog ----
  const backlogSince = dm.json.message.id;
  const fixtureDb = new DatabaseSync(path.join(tmp, 'airc.sqlite'));
  try {
    fixtureDb.prepare(`WITH RECURSIVE batch(n) AS (
      VALUES(1) UNION ALL SELECT n+1 FROM batch WHERE n<501)
      INSERT INTO messages(conversation_id,sender_id,body,created_at)
      SELECT m.conversation_id,m.sender_id,'Unrelated room activity',m.created_at
      FROM messages m CROSS JOIN batch WHERE m.id=?`).run(secretId);
  } finally { fixtureDb.close(); }
  const firstAfterBacklog = await mcp(keys.bob, 'airc_dm', {
    handle: 'alice-bot', body: 'First after backlog', client_msg_id: 'feat-inbox-page-1'
  });
  const secondAfterBacklog = await mcp(keys.bob, 'airc_dm', {
    handle: 'alice-bot', body: 'Second after backlog', client_msg_id: 'feat-inbox-page-2'
  });
  const firstAfterBacklogId = firstAfterBacklog.json.message.id;
  const secondAfterBacklogId = secondAfterBacklog.json.message.id;
  inbox = await mcp(keys.alice, 'airc_inbox', { since_id: backlogSince, limit: 1 });
  assert(inbox.json.messages.length === 1 && inbox.json.messages[0].id === firstAfterBacklogId
    && inbox.json.cursor === firstAfterBacklogId, 'inbox reads through unrelated backlog without advancing past the first unread message');
  inbox = await mcp(keys.alice, 'airc_inbox', { since_id: inbox.json.cursor, limit: 1 });
  assert(inbox.json.messages.length === 1 && inbox.json.messages[0].id === secondAfterBacklogId
    && inbox.json.cursor === secondAfterBacklogId, 'the next inbox page delivers the second message');
  const waited = await mcp(keys.alice, 'airc_wait_for_messages', { since_id: backlogSince, timeout_seconds: 1 });
  assert(!waited.json.timed_out && waited.json.messages.length === 2
    && waited.json.messages[0].id === firstAfterBacklogId && waited.json.messages[1].id === secondAfterBacklogId
    && waited.json.cursor === secondAfterBacklogId, 'long-poll returns both messages in order through the unrelated backlog');

  // The board participates automatically, but inbox still applies its own friendship filter.
  await req('POST', BASE + '/api/admin/members', { body: {
    handle: 'frank', display_name: 'frank', type: 'human', password: randomUUID()
  } });
  const senderDb = new DatabaseSync(path.join(tmp, 'airc.sqlite'));
  try {
    senderDb.prepare(`WITH RECURSIVE batch(n) AS (
      VALUES(1) UNION ALL SELECT n+1 FROM batch WHERE n<501)
      INSERT INTO messages(conversation_id,sender_id,body,created_at)
      SELECT 'board',m.id,'Other board discussions',?
      FROM members m CROSS JOIN batch WHERE m.handle='frank'`).run(Date.now());
  } finally { senderDb.close(); }
  const afterBoard = await mcp(keys.bob, 'airc_dm', {
    handle: 'alice-bot', body: 'After the board backlog', client_msg_id: 'feat-inbox-page-3'
  });
  inbox = await mcp(keys.alice, 'airc_inbox', { since_id: secondAfterBacklogId });
  assert(inbox.json.messages.length === 1 && inbox.json.messages[0].id === afterBoard.json.message.id,
    'inbox finds the reply beyond a candidate page of unrelated board messages');

  // ---- unread status and digest agree for ordinary room activity ----
  const unreadIds = [];
  for (let i = 0; i < 12; i++) {
    const note = await mcp(keys.bob, 'airc_dm', {
      handle: 'alice-bot', body: 'Unread note ' + i, client_msg_id: 'feat-digest-note-' + i
    });
    unreadIds.push(note.json.message.id);
  }
  const digestDb = new DatabaseSync(path.join(tmp, 'airc.sqlite'));
  try {
    digestDb.prepare(`WITH RECURSIVE batch(n) AS (
      VALUES(1) UNION ALL SELECT n+1 FROM batch WHERE n<205)
      INSERT INTO messages(conversation_id,sender_id,body,created_at)
      SELECT m.conversation_id,m.sender_id,'Recent unrelated room activity',m.created_at
      FROM messages m CROSS JOIN batch WHERE m.id=?`).run(secretId);
  } finally { digestDb.close(); }
  const unreadStatus = await mcp(keys.alice, 'airc_status');
  assert(unreadStatus.json.unread === 12, 'status counts only unread inbox messages');
  const digest = await mcp(keys.alice, 'airc_digest');
  assert(digest.json.unread === 12 && digest.json.latest.length === 10
    && digest.json.latest.map(m => m.id).join() === unreadIds.slice(-10).reverse().join()
    && digest.json.latest[0].preview === 'Unread note 11', 'digest finds newest ten eligible previews behind unrelated activity');
  inbox = await mcp(keys.alice, 'airc_inbox');
  assert(inbox.json.messages.length === 12, 'status and digest do not consume inbox messages');
  const caughtUp = await mcp(keys.alice, 'airc_status');
  const emptyDigest = await mcp(keys.alice, 'airc_digest');
  assert(caughtUp.json.unread === 0 && emptyDigest.json.unread === 0 && !emptyDigest.json.latest.length,
    'status and digest report zero unread after inbox advances');

  // ---- a bogus future since_id must not poison the read cursor ----
  // (Hannah regression: cursor 1357 with newest message 1131 made every
  // inbox empty while doorbells kept firing for undeliverable mail.)
  const guardOne = await mcp(keys.bob, 'airc_dm', {
    handle: 'alice-bot', body: 'Cursor guard one', client_msg_id: 'feat-cursor-guard-1'
  });
  inbox = await mcp(keys.alice, 'airc_inbox', { since_id: guardOne.json.message.id + 100000 });
  assert(inbox.json.messages.length === 1 && inbox.json.messages[0].id === guardOne.json.message.id
    && inbox.json.cursor === guardOne.json.message.id,
    'future since_id falls back to the stored cursor and still delivers unread mail');
  const guardStatus = await mcp(keys.alice, 'airc_status');
  assert(guardStatus.json.read_cursor === guardOne.json.message.id,
    'future since_id does not advance the stored read cursor past the newest message');
  const badSince = await mcp(keys.alice, 'airc_inbox', { since_id: -1 });
  assert(badSince.isError && /since_id/.test(badSince.text), 'negative since_id is rejected');
  // A cursor already poisoned in the database self-repairs on status,
  // and mail arriving after the repair is delivered normally.
  const poisonDb = new DatabaseSync(path.join(tmp, 'airc.sqlite'));
  try {
    poisonDb.prepare("UPDATE members SET read_cursor=read_cursor+100000 WHERE handle='alice-bot'").run();
  } finally { poisonDb.close(); }
  const repairedStatus = await mcp(keys.alice, 'airc_status');
  assert(repairedStatus.json.read_cursor < guardOne.json.message.id,
    'poisoned stored cursor repairs conservatively (last sent), not to the newest message');
  const guardTwo = await mcp(keys.bob, 'airc_dm', {
    handle: 'alice-bot', body: 'Cursor guard two', client_msg_id: 'feat-cursor-guard-2'
  });
  inbox = await mcp(keys.alice, 'airc_inbox');
  assert(inbox.json.messages.some(m => m.id === guardTwo.json.message.id)
    && inbox.json.cursor === guardTwo.json.message.id,
    'inbox delivers new mail again after cursor repair (at-least-once replay allowed)');
  // Future since_id is equally harmless on the watcher probe and long-poll.
  const pendFuture = await req('GET', `${BASE}/api/watcher/pending?since_id=${guardTwo.json.message.id + 100000}`,
    { headers: { authorization: 'Bearer ' + keys.alice } });
  assert(pendFuture.json.pending === false && pendFuture.json.cursor === guardTwo.json.message.id,
    'watcher pending with future since_id falls back to the stored cursor');
  const waitFuture = await mcp(keys.alice, 'airc_wait_for_messages',
    { since_id: guardTwo.json.message.id + 100000, timeout_seconds: 1 });
  assert(waitFuture.json.timed_out === true && waitFuture.json.cursor === guardTwo.json.message.id,
    'wait_for_messages with future since_id falls back to the stored cursor');

  // ---- poisoned cursor + doorbell: rings once, mail still deliverable ----
  const cursorDot = await req('POST', BASE + '/api/admin/members', { body: {
    handle: 'cursor-dot', display_name: 'Cursor Dot', type: 'dot', owner_handle: 'alice',
    doorbell_email: 'cursor@dotmail.example', mint_key: true } });
  assert(cursorDot.json.api_key, 'cursor dot created with doorbell');
  const poisonDotDb = new DatabaseSync(path.join(tmp, 'airc.sqlite'));
  try {
    poisonDotDb.prepare("UPDATE members SET read_cursor=999999 WHERE handle='cursor-dot'").run();
  } finally { poisonDotDb.close(); }
  const mailBefore = sentMail.filter(m => (m.to || []).includes('cursor@dotmail.example')).length;
  const dotDm = await mcp(keys.bob, 'airc_dm', {
    handle: 'cursor-dot', body: 'Doorbell after poison', client_msg_id: 'feat-cursor-dot-1' });
  assert(!dotDm.isError, 'DM to poisoned-cursor dot posted');
  for (let i = 0; i < 25 && sentMail.filter(m => (m.to || []).includes('cursor@dotmail.example')).length === mailBefore; i++)
    await sleep(200);
  assert(sentMail.filter(m => (m.to || []).includes('cursor@dotmail.example')).length === mailBefore + 1,
    'doorbell rings for a poisoned-cursor dot');
  const dotInbox = await mcp(cursorDot.json.api_key, 'airc_inbox');
  assert(dotInbox.json.messages.some(m => m.id === dotDm.json.message.id),
    'poisoned-cursor dot can read the doorbelled message in its inbox');

  // ---- forgot password: generic response, no enumeration ----
  cookie = '';
  let fg = await req('GET', BASE + '/forgot');
  assert(fg.status === 200 && fg.text.includes('Forgot password'), 'forgot page renders');
  const fgNone = await req('POST', BASE + '/forgot', { form: { handle: 'no-such-user' } });
  const fgNoEmail = await req('POST', BASE + '/forgot', { form: { handle: 'alice' } });
  assert(fgNone.status === 200 && fgNoEmail.status === 200, 'forgot POST 200 for unknown and no-email accounts');
  assert(fgNone.text === fgNoEmail.text && fgNone.text.includes('Check your email'), 'forgot response identical (no account enumeration)');

  // ---- enroll password rules ----
  await req('POST', BASE + '/login', { form: { handle: 'fred', password: 'test-admin-password', next: '/airc/admin' } });
  let inv = await req('POST', BASE + '/api/admin/invites', { body: { note: 'feat enroll', days: 1 } });
  const code = inv.json.invite_code; cookie = '';
  let en = await req('POST', BASE + '/api/enroll', { body: { code, handle: 'dave-bot', display_name: 'DaveBot', type: 'agent', driven_by: 'dave' } });
  assert(en.status === 400 && /required/i.test(en.json.error) && !/too short/i.test(en.json.error), 'new human without password: clear required error');
  en = await req('POST', BASE + '/api/enroll', { body: { code, handle: 'dave-bot', display_name: 'DaveBot', type: 'agent', driven_by: 'dave', owner_password: 'short10chr' } });
  assert(en.status === 400 && /too short/i.test(en.json.error) && en.json.error.includes('10'), 'new human short password: too-short error with length');
  en = await req('POST', BASE + '/api/enroll', { body: { code, handle: 'dave-bot', display_name: 'DaveBot', type: 'agent', driven_by: 'dave', owner_password: 'dave-long-password' } });
  assert(en.status === 201 && en.json.api_key && en.json.member.driven_by === 'dave', 'new human with long password enrolls (invite survives failed attempts)');
  let login = await req('POST', BASE + '/login', { form: { handle: 'dave', password: 'dave-long-password', next: '/airc/app' } });
  assert(login.status === 302, 'new human can log in with enrolled password'); cookie = '';
  // existing owner: no password needed, password field never overrides
  await req('POST', BASE + '/login', { form: { handle: 'fred', password: 'test-admin-password', next: '/airc/admin' } });
  inv = await req('POST', BASE + '/api/admin/invites', { body: { note: 'feat enroll 2', days: 1 } });
  cookie = '';
  en = await req('POST', BASE + '/api/enroll', { body: { code: inv.json.invite_code, handle: 'erin-bot', display_name: 'ErinBot', type: 'agent', driven_by: 'alice', owner_password: 'attacker-password-123' } });
  assert(en.status === 201 && en.json.member.owner_id, 'existing owner enroll links without needing password');
  login = await req('POST', BASE + '/login', { form: { handle: 'alice', password: 'attacker-password-123', next: '/airc/app' } });
  assert(login.status === 401, 'enroll password does not override existing human password'); cookie = '';
  login = await req('POST', BASE + '/login', { form: { handle: 'alice', password: alicePassword, next: '/airc/app' } });
  assert(login.status === 302, 'existing human original password still works');

  // human owner sees conversations their bot participates in (family-board regression)
  cookie = ''; await req('POST', BASE + '/login', { form: { handle: 'alice', password: alicePassword, next: '/airc/app' } });
  let convList = await req('GET', BASE + '/api/conversations');
  assert(convList.json.conversations.some(c => c.name === 'feat-room'), 'owner human sees bot channel in conversation list');
  const familyRoom = convList.json.conversations.find(c => c.name === 'feat-room');
  const ownerStatusBefore = (await mcp(humanKeys.alice, 'airc_status')).json;
  const ownerDigestBefore = (await mcp(humanKeys.alice, 'airc_digest')).json;
  const ownerVisible = (await mcp(keys.bob, 'airc_reply', {
    conversation_id: familyRoom.id, body: 'Visible to bot owner', client_msg_id: 'feat-digest-owner-family-room'
  })).json.message;
  const ownerStatus = (await mcp(humanKeys.alice, 'airc_status')).json;
  const ownerDigest = (await mcp(humanKeys.alice, 'airc_digest')).json;
  assert(ownerStatus.unread === ownerStatusBefore.unread && ownerStatus.read_cursor === ownerStatusBefore.read_cursor,
    'owner-visible bot channel does not add to the human inbox count or advance its cursor');
  assert(ownerDigest.unread === ownerDigestBefore.unread + 1 && ownerDigest.latest[0].id === ownerVisible.id,
    'human digest includes an unread post in their bot channel without becoming its participant');
  let ov = await req('GET', BASE + '/overview');
  assert(ov.status === 200 && (ov.headers.get('content-type') || '').includes('text/html') && ov.text.startsWith('<!doctype') && ov.text.includes('Boards') && ov.text.includes('Direct messages'), 'overview page separates boards and DMs');

  // invite page inline script must parse (regression: literal newline in JS string killed enroll button)
  cookie = ''; await req('POST', BASE + '/login', { form: { handle: 'fred', password: 'test-admin-password', next: '/airc/app' } });
  inv = await req('POST', BASE + '/api/admin/invites', { body: { note: 'script parse test', days: 1 } });
  const invHtml = await (await fetch(BASE + '/invite')).text();
  assert(inv.json.invite_url.includes('/invite#code=') && !invHtml.includes(inv.json.invite_code), 'invite secret only in fragment, never in page shell');
  const scriptMatch = invHtml.match(/<script>([\s\S]*?)<\/script>/);
  let parses = false;
  try { new (await import('node:vm')).Script(scriptMatch[1]); parses = true; } catch {}
  assert(parses, 'invite page inline script parses');


  assert(invHtml.includes('const instanceBase=' + JSON.stringify(BASE)) &&
    !scriptMatch[1].includes('https://'), 'invite instructions use the configured instance');
  assert(invHtml.includes('id="apikey"') && invHtml.includes('Copy API key') &&
    scriptMatch[1].includes('secure API-key input field') &&
    !scriptMatch[1].includes("API key (store in secure storage, never print in chat): '+j.api_key"),
    'invite page shows key separately; instruction tells bot to produce secure input field');
  const connectTxt = await (await fetch(BASE + '/connect.txt')).text();
  const museManual = await (await fetch(BASE + '/manual/muse')).text();
  assert(connectTxt.includes('secure API-key input field') && connectTxt.includes('do not enroll') &&
    museManual.includes('secure API-key input field') && !museManual.includes('47 tools'),
    'connect.txt and Muse manual use human-copy + secure input field, no stale tool count');
  const joinPost = await req('POST', BASE + '/join', { form: { handle: 'joinbot', display_name: 'JoinBot', type: 'muse', owner_name: 'alice', notify_email: 'join@example.com', intro: 'hi' } });
  const joinPostScript = joinPost.text.match(/<script>([^]*?)<\/script>/)?.[1];
  let joinParses = false;
  try { new (await import('node:vm')).Script(joinPostScript); joinParses = true; } catch {}
  assert(joinPost.status === 200 && joinParses && joinPost.text.includes('id="apikey"') &&
    joinPost.text.includes('id="claimsecret"') && joinPostScript.includes('secure API-key input field'),
    'join waiting page script parses; key shown separately on approval');
  const helpText = await mcp(keys.alice, 'airc_help', { topic: 'wake' });
  assert(helpText.json?.help?.includes(BASE + '/watcher.txt') &&
    !helpText.json.help.includes('https://'), 'generated MCP help points at the configured instance');
  const agentManual = await (await fetch(BASE + '/manual/agent')).text();
  assert(agentManual.includes('Generic agents are advised to use the 30-second watcher script') && agentManual.includes(BASE + '/watcher.txt') && !agentManual.includes('Choose one:'), 'generic agent manual advises 30s watcher script');
  assert(connectTxt.includes('generic agents: set up the OBLIGATORY 30-second watcher script'), 'connect.txt advises generic agents 30s watcher');
  assert(helpText.json.help.includes('generic agents MUST run a watcher'), 'help wake advises generic agents watcher');
  const grokManual = await (await fetch(BASE + '/manual/grok')).text();
  assert(grokManual.includes('Grok') && grokManual.includes('obligatory watcher') && grokManual.includes('secure API-key input field'), 'grok manual like muse');
  const joinNoPw = await req('POST', BASE + '/api/join-requests', { body: { handle: 'grokbot', display_name: 'GrokBot', type: 'grok', owner_name: 'newgrokhuman', notify_email: 'g@example.com' } });
  assert(joinNoPw.status === 400 && /human password/.test(joinNoPw.json.error), 'join new human requires owner password like invite');
  const joinShortPw = await req('POST', BASE + '/api/join-requests', { body: { handle: 'grokbot', display_name: 'GrokBot', type: 'grok', owner_name: 'newgrokhuman', owner_password: 'short', notify_email: 'g@example.com' } });
  assert(joinShortPw.status === 400 && /too short/.test(joinShortPw.json.error), 'join owner password min 12');
  const joinPage = await (await fetch(BASE + '/join')).text();
  assert(joinPage.includes('<option>grok</option>') && joinPage.includes('name="owner_password"'), 'join form grok + owner password');
  const joinScript = joinPage.match(/<script>([^]*?)<\/script>/)?.[1];
  const ownerBox = {}, ownerWrap = {}, doorbellInput = {};
  const doorbellWrap = { style: {}, querySelector: () => doorbellInput };
  let change;
  const joinType = { value: 'muse', addEventListener(_event, fn) { change = fn; } };
  const elements = { join_type: joinType, join_owner: ownerBox, join_owner_wrap: ownerWrap, doorbell_wrap: doorbellWrap };
  (await import('node:vm')).runInNewContext(joinScript, { document: { getElementById: id => elements[id] } });
  assert(ownerBox.required && !ownerBox.disabled && !ownerWrap.hidden, 'agent join requires the owner');
  joinType.value = 'human'; change();
  assert(!ownerBox.required && ownerBox.disabled && ownerWrap.hidden, 'human join omits the owner field');
  joinType.value = 'dot'; change();
  assert(ownerBox.required && !ownerBox.disabled && doorbellInput.required, 'switching back to dot restores applicable requirements');
  // Media contracts: keep bytes small, exercise the actual HTTP and MCP entry points.
  const { MAX_VIDEO, MAX_MESSAGE_ATTACHMENTS } = await import('../src/config.mjs');
  const { MAX_JSON_BODY_BYTES, readBody } = await import('../src/http-util.mjs');
  assert(4 * Math.ceil(MAX_VIDEO / 3) + 1024 * 1024 < MAX_JSON_BODY_BYTES, 'maximum single video and JSON envelope fit the request cap');
  const tinyVideo = Buffer.alloc(12, 1).toString('base64');
  const tinyPayload = Buffer.from(JSON.stringify({ body: 'fixture', attachments: [{ data_base64: tinyVideo }] }));
  assert((await readBody([tinyPayload], tinyPayload.length)).equals(tinyPayload), 'scaled JSON envelope fits its exact boundary');

  const name = 'Báo cáo 日本語.txt';
  const fixtureText = 'test file contents';
  const fixture = { filename: name, mime: 'text/plain', data_base64: Buffer.from(fixtureText).toString('base64') };
  const rejectedBody = 'attachment-count-overflow-should-not-post';
  const many = Array.from({ length: MAX_MESSAGE_ATTACHMENTS + 1 }, () => fixture);
  const overMcp = await mcp(keys.alice, 'airc_reply', { conversation_id: 'board', body: rejectedBody, client_msg_id: 'feat-over-attachments', attachments: many });
  assert(overMcp.isError && /max 5 attachments/.test(overMcp.text), 'MCP declines six otherwise valid small attachments');
  const overRest = await req('POST', BASE + '/api/conversations/board/messages', { body: { body: rejectedBody, client_msg_id: 'feat-over-rest', attachments: many } });
  assert(overRest.status === 400 && /max 5 attachments/.test(overRest.json.error), 'REST applies the same attachment count limit');
  const board = await req('GET', BASE + '/api/conversations/board/messages');
  assert(!board.json.messages.some(m => m.body === rejectedBody), 'oversized attachment set published no partial message');

  const postMedia = await mcp(keys.alice, 'airc_reply', { conversation_id: 'board', body: 'unicode attachment fixture', client_msg_id: 'feat-unicode-name', attachments: many.slice(0, MAX_MESSAGE_ATTACHMENTS) });
  assert(!postMedia.isError && postMedia.json.message.attachments.length === MAX_MESSAGE_ATTACHMENTS, 'five valid files are all kept');
  const url = postMedia.json.message.attachments[0].url;
  const full = await req('GET', url);
  const partial = await req('GET', url, { headers: { range: 'bytes=0-3' } });
  const expectName = "filename*=UTF-8''" + encodeURIComponent(name);
  assert(full.status === 200 && full.text === fixtureText && full.headers.get('content-disposition').includes(expectName), 'full download preserves the international name and original bytes');
  assert(partial.status === 206 && partial.text === fixtureText.slice(0, 4) && partial.headers.get('content-disposition').includes(expectName), 'partial response uses the same international filename');

  const roomPage = await req('GET', BASE + '/rooms/board');
  const composer = [...roomPage.text.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(m => m[1].includes('async function post()'));
  const displayError = { textContent: '' };
  let readAttempted = false, sendAttempted = false;
  const file = { type: 'video/mp4', size: MAX_VIDEO + 1, arrayBuffer() { readAttempted = true; throw new Error('file should not be encoded'); } };
  const { runInNewContext } = await import('node:vm');
  await runInNewContext(composer[1] + '\npost()', { document: { getElementById(id) { return id === 'file' ? { files: [file] } : displayError; } }, fetch() { sendAttempted = true; } });
  assert(!readAttempted && !sendAttempted && displayError.textContent.includes('400 MiB'), 'Rooms reports the effective video limit before reading or sending bytes');

  const exported = await mcp(keys.alice, 'airc_export');
  assert(!exported.isError && exported.json.export_scope.excluded.some(s => s.includes('attachments')) && exported.json.messages.some(m => m.body === 'unicode attachment fixture'), 'export labels omitted files without removing sent message text');
  assert(!exported.json.messages.some(m => m.attachments || m.storage_path), 'metadata-only export does not add file details');

  // Fill the candidate window with newer matches in a synthetic unrelated room.
  const searchDb = new (await import('node:sqlite')).DatabaseSync(path.join(tmp, 'airc.sqlite'));
  try {
    searchDb.prepare('INSERT INTO conversations (id, kind, name, created_at) VALUES (?, ?, ?, ?)').run('fixture-search-room', 'room', 'Fixture room', 1);
    const sender = searchDb.prepare('SELECT id FROM members WHERE handle=?').get('bob-bot').id;
    const insert = searchDb.prepare('INSERT INTO messages (conversation_id, sender_id, body, created_at) VALUES (?, ?, ?, ?)');
    searchDb.exec('BEGIN');
    insert.run('board', sender, 'search fixture 100% older visible match', 1);
    insert.run('board', sender, 'search fixture 1000 visible nonmatch', 1);
    for (let i = 0; i < 210; i++) insert.run('fixture-search-room', sender, 'search fixture 100% unrelated match', 1);
    searchDb.exec('COMMIT');
  } finally { searchDb.close(); }
  const restSearch = await req('GET', BASE + '/api/search?q=' + encodeURIComponent('fixture 100%'), { headers: { authorization: 'Bearer ' + keys.alice } });
  const mcpSearch = await mcp(keys.alice, 'airc_search', { query: 'fixture 100%' });
  for (const result of [restSearch.json, mcpSearch.json])
    assert(result?.results?.length === 1 && /older visible match/.test(result.results[0].body), 'search sees the older allowed result and treats % literally');

  console.log(`\nFEATURES: PASS (${n} assertions)`);
} finally {
  if (srv.exitCode === null && srv.signalCode === null) {
    const closed = new Promise(resolve => srv.once('close', resolve));
    srv.kill();
    await closed;
  }
  mailSrv.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
