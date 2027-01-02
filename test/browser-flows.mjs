/* Browser checks for OAuth connection consent and report-scoped moderation.
 *
 * Consent: approve stores exactly the selected room grants, deny stores nothing, and
 * identities the signed-in human does not own are refused.
 * Moderation: a scoped operator can open and close a case inside its window, and is
 * denied once the case is closed or its window has expired; ordinary members cannot
 * reach the moderation pages at all.
 *
 * Run from the repository root (CI's browser job does this after browser-smoke.mjs):
 *   node test/browser-flows.mjs
 * Playwright is not a package.json dependency, so this file is not part of `npm test`.
 * Runs only against a throwaway loopback server and synthetic users and rooms.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { chromium } from 'playwright';
import { startServer, api, login, newSession, ADMIN_HANDLE, ADMIN_PASSWORD } from './browser-harness.mjs';

const CALLBACK = 'http://localhost:54321/callback';
const PASSWORD = 'synthetic-browser-password';

async function createHuman(server, adminCookie, handle, extra = {}) {
  const created = await api(server, 'POST', '/api/admin/members', { cookie: adminCookie,
    body: { handle, display_name: handle, type: 'human', password: PASSWORD, ...extra } });
  assert.equal(created.status, 201, created.text);
  return { id: created.json.member.id, cookie: await login(server, handle, PASSWORD) };
}

async function createRoom(server, adminCookie, name) {
  const created = await api(server, 'POST', '/api/conversations', { cookie: adminCookie, body: { kind: 'room', name } });
  assert.equal(created.status, 201, created.text);
  return created.json.id;
}

// Fresh PKCE authorization request for the registered loopback client.
function authorizeRequest(server, clientId) {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const state = crypto.randomBytes(8).toString('hex');
  const params = new URLSearchParams({ client_id: clientId, redirect_uri: CALLBACK, response_type: 'code',
    scope: 'airc:read airc:reply offline_access', state,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256', resource: server.base + '/mcp' });
  return { verifier, state, url: server.base + '/oauth/authorize?' + params };
}

async function consentChecks(browser, server, adminCookie) {
  const alpha = await createRoom(server, adminCookie, 'Consent Alpha');
  const beta = await createRoom(server, adminCookie, 'Consent Beta');
  const registered = await api(server, 'POST', '/oauth/register',
    { body: { client_name: 'Consent fixture', redirect_uris: [CALLBACK] } });
  assert.equal(registered.status, 201, registered.text);
  const clientId = registered.json.client_id;
  const connectionsFor = () => server.query('SELECT id FROM connections WHERE client_id=?', clientId);
  const grantsOf = connectionId => Object.fromEntries(server.query(
    'SELECT conversation_id, can_read, can_reply FROM connection_grants WHERE connection_id=?', connectionId)
    .map(g => [g.conversation_id, [g.can_read, g.can_reply]]));

  const context = await newSession(browser, server, adminCookie);
  try {
    // Each request gets a fresh page: the previous callback left its page on a refused-connection error page.
    let page = await context.newPage();
    const next = async () => { await page.close(); page = await context.newPage(); };
    const box = (kind, id) => page.locator(`input[name="${kind}_${id}"]`);

    // Approve with a deliberate selection: every room defaults to read + reply.
    const approved = authorizeRequest(server, clientId);
    await page.goto(approved.url);
    await page.getByRole('heading', { name: 'Connect Consent fixture to aiRC' }).waitFor();
    assert.equal(await page.locator('input[name^="read_"]').count(), 4, 'consent lists the four visible rooms');
    assert.equal(await box('read', alpha).isChecked(), true, 'defaults to read');
    assert.equal(await box('reply', alpha).isChecked(), true, 'defaults to reply');
    await box('read', 'board').uncheck();
    await box('reply', 'board').uncheck();
    await box('reply', 'general').uncheck();
    await box('reply', beta).uncheck();
    const callback = page.waitForRequest(request => request.url().startsWith(CALLBACK + '?'));
    await page.getByRole('button', { name: 'Approve connection' }).click();
    // The loopback callback has no listener here, so the browser's request to it is observed, not loaded.
    const landed = new URL((await callback).url());
    assert.equal(landed.pathname, '/callback');
    assert.equal(landed.searchParams.get('state'), approved.state, 'state survives the round trip');
    assert.match(landed.searchParams.get('code') || '', /^airc_code_/, 'approval issues a code');
    assert.equal(landed.searchParams.get('error'), null);

    const [connection] = connectionsFor();
    assert(connection, 'approval records one connection');
    assert.deepEqual(grantsOf(connection.id), {
      general: [1, 0], [alpha]: [1, 1], [beta]: [1, 0],
    }, 'approve stores exactly the selected grants (board is not granted)');

    const token = await api(server, 'POST', '/oauth/token', { form: { grant_type: 'authorization_code',
      code: landed.searchParams.get('code'), client_id: clientId, redirect_uri: CALLBACK,
      code_verifier: approved.verifier, resource: server.base + '/mcp' } });
    assert.equal(token.status, 200, token.text);
    assert(token.json.access_token, 'the approved code exchanges for a token');

    // Deny: the browser is sent back with access_denied and the connection count does not change.
    const before = connectionsFor().length;
    const denied = authorizeRequest(server, clientId);
    await next();
    await page.goto(denied.url);
    await page.getByRole('heading', { name: 'Connect Consent fixture to aiRC' }).waitFor();
    const refusedCallback = page.waitForRequest(request => request.url().startsWith(CALLBACK + '?'));
    await page.getByRole('button', { name: 'Deny', exact: true }).click();
    const refused = new URL((await refusedCallback).url());
    assert.equal(refused.searchParams.get('error'), 'access_denied');
    assert.equal(refused.searchParams.get('code'), null, 'deny issues no code');
    assert.equal(refused.searchParams.get('state'), denied.state);
    assert.equal(connectionsFor().length, before, 'deny records no connection');
    assert.equal(server.query("SELECT COUNT(*) AS n FROM audit WHERE action='oauth.consent.denied'")[0].n >= 1, true, 'deny is audited');

    // Approve with nothing selected: the connection exists but grants no room at all.
    const empty = authorizeRequest(server, clientId);
    await next();
    await page.goto(empty.url);
    await page.getByRole('heading', { name: 'Connect Consent fixture to aiRC' }).waitFor();
    for (const id of [alpha, beta, 'general', 'board']) {
      await box('read', id).uncheck();
      await box('reply', id).uncheck();
    }
    const emptyCallback = page.waitForRequest(request => request.url().startsWith(CALLBACK + '?'));
    await page.getByRole('button', { name: 'Approve connection' }).click();
    assert.match((await emptyCallback).url(), /code=airc_code_/);
    const emptyConnection = connectionsFor().find(c => c.id !== connection.id);
    assert(emptyConnection, 'empty approval records its connection');
    assert.deepEqual(grantsOf(emptyConnection.id), {}, 'empty selection grants nothing');
  } finally {
    await context.close();
  }

  // Invalid and unauthorised submissions, over HTTP with the same session.
  const dana = await createHuman(server, adminCookie, 'dana');
  const me = await api(server, 'GET', '/api/me', { cookie: adminCookie });
  const adminId = me.json.member.id;
  const submit = (cookie, fields) => api(server, 'POST', '/oauth/authorize', { cookie,
    form: { client_id: clientId, redirect_uri: CALLBACK, response_type: 'code', code_challenge: 'x'.repeat(43),
      code_challenge_method: 'S256', state: 'bad', decision: 'approve', ...fields } });
  const connectionCount = connectionsFor().length;
  let res = await submit(adminCookie, { member_id: 'mem_does_not_exist' });
  assert.equal(res.status, 403, 'an unknown identity is refused');
  res = await submit(dana.cookie, { member_id: adminId });
  assert.equal(res.status, 403, 'another human cannot consent as an identity they do not own');
  res = await submit(adminCookie, { member_id: adminId, redirect_uri: 'http://localhost:54321/other' });
  assert.equal(res.status, 400, 'a redirect URI outside the registration is refused');
  assert.equal(connectionsFor().length, connectionCount, 'refused submissions record no connection');
}

async function moderationChecks(browser, server, adminCookie) {
  const alice = await createHuman(server, adminCookie, 'alice');
  const bob = await createHuman(server, adminCookie, 'bob');
  const carol = await createHuman(server, adminCookie, 'carol');
  const mod = await createHuman(server, adminCookie, 'mod', { role: 'operator' });
  // Alice and Bob are friends, so their direct messages are allowed (same seeding as the existing moderation test).
  server.run("INSERT INTO friendships(id,from_owner,to_owner,status,scopes,created_at) VALUES('fr-ab',?,?,'approved','all',?)",
    alice.id, bob.id, Date.now());
  const aliceCookie = alice.cookie, bobCookie = bob.cookie, carolCookie = carol.cookie, modCookie = mod.cookie;
  const tool = async (cookie, name, args) => {
    const res = await api(server, 'POST', '/mcp', { cookie,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
    const text = res.json?.result?.content?.[0]?.text;
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    return { isError: !!res.json?.result?.isError, parsed, text };
  };

  // Two reports from alice to bob. The second one's window is expired below, so it is denied as a closed/expired case.
  const sendReport = async (body, reason) => {
    const sent = await tool(aliceCookie, 'airc_dm', { handle: 'bob', body, client_msg_id: 'm-' + body });
    assert.equal(sent.isError, false, sent.text);
    const reported = await tool(bobCookie, 'airc_report', { message_id: sent.parsed.message.id, reason });
    assert.equal(reported.isError, false, reported.text);
    return reported.parsed.report_id;
  };
  const inScope = await sendReport('synthetic reported body one', 'synthetic explanation one');
  const expired = await sendReport('synthetic reported body two', 'synthetic explanation two');
  server.run('UPDATE reports SET access_expires_at=? WHERE id=?', Date.now() - 1000, expired);

  // An ordinary member sees no case content and cannot reach the moderation pages.
  const carolCases = await tool(carolCookie, 'airc_report', { action: 'list' });
  assert.equal(carolCases.parsed.cases.length, 0, 'a member lists no cases');
  const carolContext = await newSession(browser, server, carolCookie);
  try {
    const page = await carolContext.newPage();
    const response = await page.goto(server.base + '/moderation');
    assert.equal(response.status(), 403);
    await page.getByRole('heading', { name: 'Admin/operator only' }).waitFor();
    assert.equal((await page.content()).includes('synthetic explanation'), false, 'member page shows no case content');
  } finally {
    await carolContext.close();
  }

  // The scoped operator: list is metadata only; opens, views and closes the in-scope case.
  const modContext = await newSession(browser, server, modCookie);
  try {
    const page = await modContext.newPage();
    await page.goto(server.base + '/moderation');
    await page.getByRole('heading', { name: 'Moderation cases' }).waitFor();
    const listText = await page.locator('main').innerText();
    assert.equal(listText.includes('synthetic explanation'), false, 'list shows metadata only');
    assert.equal(listText.includes('synthetic reported body'), false, 'list shows no message body');
    const row = id => page.locator('.li', { hasText: id });

    await row(inScope).getByRole('button', { name: 'Open case' }).click();
    await page.getByRole('heading', { name: 'Case ' + inScope }).waitFor();
    assert.match(await page.locator('main').innerText(), /synthetic explanation one/, 'in-scope case shows its explanation');
    assert.match(await page.locator('main').innerText(), /synthetic reported body one/, 'in-scope case shows the reported message');
    assert.equal((await page.content()).includes('synthetic explanation two'), false, 'another case\'s explanation stays out of this view');
    await page.getByLabel('Resolution').fill('synthetic: warned alice');
    await page.getByRole('button', { name: 'Close case (revokes case tokens)' }).click();
    await page.waitForURL(/\/airc\/moderation$/);
    assert.equal(await row(inScope).getByRole('button', { name: 'Open case' }).count(), 0, 'a closed case offers no Open');
    await row(inScope).getByText('closed', { exact: false }).waitFor();

    // Out of scope: the expired case is refused in the browser, with no content.
    await row(expired).getByRole('button', { name: 'Open case' }).click();
    await page.getByText(/access window has expired/).waitFor();
    assert.equal((await page.content()).includes('synthetic explanation two'), false, 'expired case shows no content');

    // Out of scope over HTTP: a closed case cannot be opened again, and its token path is refused.
    const reopened = await api(server, 'POST', `/moderation/${inScope}/open`, { cookie: modCookie, form: {} });
    assert.equal(reopened.status, 410, reopened.text.slice(0, 200));
    assert.equal(reopened.text.includes('synthetic explanation'), false, 'refusal leaks no content');
    const noToken = await api(server, 'GET', `/api/admin/reports/${inScope}/case`, { cookie: modCookie });
    assert.equal(noToken.status, 403, 'the JSON case view needs a case token');

    const denials = server.query("SELECT COUNT(*) AS n FROM audit WHERE action='moderation.case.denied'");
    assert(denials[0].n >= 2, 'out-of-scope attempts are audited');
    assert(server.query("SELECT COUNT(*) AS n FROM audit WHERE action='moderation.case.close' AND actor='mod'")[0].n === 1,
      'the close is audited to the operator');
  } finally {
    await modContext.close();
  }
}

const server = await startServer();
let browser;
try {
  const adminCookie = await login(server, ADMIN_HANDLE, ADMIN_PASSWORD);
  browser = await chromium.launch();
  await consentChecks(browser, server, adminCookie);
  console.log('Browser consent: approve stores the selected grants, deny stores nothing, unauthorised submissions refused.');
  await moderationChecks(browser, server, adminCookie);
  console.log('Browser moderation: member refused, scoped operator opens and closes in scope, refused when closed or expired.');
} finally {
  try { await browser?.close(); } finally { await server.close(); }
}
