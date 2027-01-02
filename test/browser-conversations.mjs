/* Browser checks for per-member conversation state at 320px and 360px: the
 * header toolbar (pin, mute, snooze, archive, close, mark read) is reachable and
 * changes only this member's view; closed and archived rows in the list have
 * their own reopen/unarchive actions; the browse dialog lists them too; and
 * the bottom rail does not overlap the controls; opening a room reads it on the server.
 * A second pass uses two browsers for the same member: close, reopen (live, over the
 * event stream), archive and mark read done in one browser show up in the other, and
 * the server agrees after each step.
 *
 * Run from the repository root (CI's browser job runs it after browser-account.mjs):
 *   node test/browser-conversations.mjs
 * Playwright is not a package.json dependency, so this file is not part of `npm test`.
 * Runs only against a throwaway loopback server and synthetic members.
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startServer, api, login, newSession, ADMIN_HANDLE, ADMIN_PASSWORD } from './browser-harness.mjs';

const PASSWORD = 'synthetic-browser-password';
const WIDTHS = [320, 360];

async function noOverflow(page, tag) {
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(wide <= 1, `${tag}: no horizontal overflow (${wide}px)`);
}

// Every toolbar control sits inside the viewport and clear of the bottom rail.
async function reachable(page, width, tag) {
  const rail = await page.locator('.rail').first().boundingBox().catch(() => null);
  for (const id of ['stPin', 'stMute', 'stSnooze', 'stArchive', 'stClose', 'stRead']) {
    const box = await page.locator('#' + id).boundingBox();
    assert.ok(box, `${tag}: #${id} rendered`);
    assert.ok(box.x >= 0 && box.x + box.width <= width + 1, `${tag}: #${id} inside the viewport`);
    assert.ok(box.height >= 36 - 1, `${tag}: #${id} has a 36px touch target`);
    if (rail && box.y < rail.y + rail.height && box.y + box.height > rail.y && box.x < rail.x + rail.width && box.x + box.width > rail.x) {
      assert.fail(`${tag}: #${id} overlaps the bottom rail`);
    }
  }
}

// At these widths the sidebar is hidden, so the browse dialog is the conversation list.
async function openBrowse(page) {
  await page.locator('#browseBtn').click();
  await page.locator('#roomFilter').waitFor({ state: 'visible' });
  await page.locator('#roomFilter').fill('');
}

// The unread count the server reports for one conversation, as the list shows it.
async function serverUnread(server, cookie, id) {
  const r = await api(server, 'GET', '/api/conversations', { cookie });
  assert.equal(r.status, 200, r.text);
  return r.json.conversations.find(c => c.id === id)?.state?.unread;
}

// Selecting a room must read it on the server as well, not only clear the local badge.
async function waitServerRead(server, cookie, id, tag) {
  for (let i = 0; i < 100; i++) {
    if ((await serverUnread(server, cookie, id)) === 0) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail(`${tag}: server still counts the room as unread after it was opened`);
}

// The conversation state the server reports for one room, as the list returns it.
async function serverState(server, cookie, id) {
  const r = await api(server, 'GET', '/api/conversations', { cookie });
  assert.equal(r.status, 200, r.text);
  return r.json.conversations.find(c => c.id === id)?.state;
}

async function openLounge(page, lounge) {
  await page.locator('#browseBtn').click();
  await page.locator('#roomFilter').fill('lounge');
  await page.locator(`#roomResults button.chan[data-id="${lounge}"]`).click();
  await page.locator('#channelName', { hasText: 'lounge' }).waitFor();
}

// Two browsers, one member. Each step changes the room in one browser and checks the
// other: after a reload (the list is read from the server) or live while its dialog is open.
async function checkTwoBrowsers(browser, server, cookie, { lounge, noriCookie }) {
  const tag = 'two browsers';
  const a = await newSession(browser, server, cookie);
  const b = await newSession(browser, server, cookie);
  try {
    const pageA = await a.newPage();
    const pageB = await b.newPage();
    for (const page of [pageA, pageB]) {
      await page.setViewportSize({ width: 360, height: 700 });
      await page.goto(server.base + '/chat', { waitUntil: 'domcontentloaded' });
      await page.locator('#stateTools').waitFor({ state: 'visible' });
      await openLounge(page, lounge);
    }
    const reload = async page => {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('#stateTools').waitFor({ state: 'visible' });
    };
    const nori = async body => {
      const sent = await api(server, 'POST', `/api/conversations/${lounge}/messages`, { cookie: noriCookie, body: { body, client_msg_id: 'two-' + body } });
      assert.equal(sent.status, 201, sent.text);
    };
    const pressed = (page, id, value) => page.waitForFunction(([elementId, want]) =>
      document.getElementById(elementId).getAttribute('aria-pressed') === want, [id, String(value)]);
    const rowSelector = action => `#roomResults [data-state-action="${action}"][data-id="${lounge}"]`;

    // 1. A closes the room; B, reloaded, lists it under Closed with a reopen action.
    await pageA.locator('#stClose').click();
    await pressed(pageA, 'stClose', true);
    assert.equal((await serverState(server, cookie, lounge)).closed, true, `${tag}: server closed`);
    await reload(pageB);
    await openBrowse(pageB);
    await pageB.locator('#roomFilter').fill('lounge');
    await pageB.locator(rowSelector('reopen')).waitFor({ state: 'visible' });

    // 2. A new message reopens the room for this member. B's open dialog follows over the live stream.
    await nori('live reopen');
    await pageB.waitForFunction(selector => !document.querySelector(selector), rowSelector('reopen'), { timeout: 10000 });
    assert.equal((await serverState(server, cookie, lounge)).closed, false, `${tag}: a new message reopened it on the server`);
    await pageB.keyboard.press('Escape');

    // 3. A archives; B, reloaded, lists it under Archived.
    await pageA.locator('#stArchive').click();
    await pressed(pageA, 'stArchive', true);
    assert.equal((await serverState(server, cookie, lounge)).archived, true, `${tag}: server archived`);
    await reload(pageB);
    await openBrowse(pageB);
    await pageB.locator('#roomFilter').fill('lounge');
    await pageB.locator(rowSelector('unarchive')).waitFor({ state: 'visible' });

    // 4. Read: a message lands in the archived room; A marks it read; both views show no unread.
    await nori('after archive');
    for (let i = 0; i < 100 && ((await serverState(server, cookie, lounge)).unread ?? 0) === 0; i++)
      await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok((await serverState(server, cookie, lounge)).unread >= 1, `${tag}: archived room counts its own unread`);
    await pageA.locator('#stRead').click();
    await waitServerRead(server, cookie, lounge, tag);
    await reload(pageB);
    await openBrowse(pageB);
    await pageB.locator('#roomFilter').fill('lounge');
    await pageB.locator(`#roomResults button[data-id="${lounge}"]`).first().waitFor({ state: 'visible' });
    assert.equal(await pageB.locator(`#roomResults button[data-id="${lounge}"] .unread`).count(), 0,
      `${tag}: B shows no unread for the room A read`);
    await pageB.keyboard.press('Escape');
  } finally {
    await a.close();
    await b.close();
  }
}

async function checkWidth(browser, server, cookie, width, fixtures) {
  const tag = `${width}px`;
  const member = await newSession(browser, server, cookie);
  try {
    const page = await member.newPage();
    await page.setViewportSize({ width, height: 700 });
    // A fresh message from nori makes the lounge unread again for this pass.
    const sent = await api(server, 'POST', `/api/conversations/${fixtures.lounge}/messages`,
      { cookie: fixtures.noriCookie, body: { body: 'ping ' + width, client_msg_id: 'ping-' + width } });
    assert.equal(sent.status, 201, sent.text);
    assert.ok((await serverUnread(server, cookie, fixtures.lounge)) > 0, `${tag}: lounge is unread before opening`);
    // The chat page keeps an event stream open, so 'load' may never settle; wait for the toolbar instead.
    await page.goto(server.base + '/chat', { waitUntil: 'domcontentloaded' });
    await page.locator('#stateTools').waitFor({ state: 'visible' });
    await noOverflow(page, `chat ${tag}`);
    await reachable(page, width, tag);

    // At these widths the sidebar is hidden: the browse dialog is the list. Open the lounge from it.
    await page.locator('#browseBtn').click();
    await page.locator('#roomFilter').fill('lounge');
    await page.locator(`#roomResults button.chan[data-id="${fixtures.lounge}"]`).click();
    await page.locator('#channelName', { hasText: 'lounge' }).waitFor();
    await waitServerRead(server, cookie, fixtures.lounge, tag);

    // Pin: pressed state flips.
    await page.locator('#stPin').click();
    await page.waitForFunction(() => document.getElementById('stPin').getAttribute('aria-pressed') === 'true');
    await noOverflow(page, `pinned ${tag}`);
    await page.locator('#stPin').click();
    await page.waitForFunction(() => document.getElementById('stPin').getAttribute('aria-pressed') === 'false');

    // Mute: pressed, with the note saying so.
    await page.locator('#stMute').click();
    await page.waitForFunction(() => document.getElementById('stMute').getAttribute('aria-pressed') === 'true');
    await page.getByText('Muted until you unmute.').waitFor();
    await page.locator('#stMute').click();
    await page.waitForFunction(() => document.getElementById('stMute').getAttribute('aria-pressed') === 'false');

    // Snooze: a note with the end time appears.
    await page.locator('#stSnooze').click();
    await page.getByText(/Snoozed until/).waitFor();
    await page.locator('#stMute').click();
    await page.waitForFunction(() => document.getElementById('stMute').getAttribute('aria-pressed') === 'false');

    // Archive: listed under Archived in the browse dialog, with its own unarchive action.
    await page.locator('#stArchive').click();
    await page.waitForFunction(() => document.getElementById('stArchive').getAttribute('aria-pressed') === 'true');
    await openBrowse(page);
    await page.locator('#roomResults [data-state-action="unarchive"]').waitFor({ state: 'visible' });
    await page.locator('#roomResults h2', { hasText: /^Archived \(\d+\)$/ }).waitFor({ state: 'visible' });
    await noOverflow(page, `archived ${tag}`);
    await page.keyboard.press('Escape');
    await page.locator('#stArchive').click();
    await page.waitForFunction(() => document.getElementById('stArchive').getAttribute('aria-pressed') === 'false');

    // Close: listed under Closed; the reopen action in the dialog brings it back.
    await page.locator('#stClose').click();
    await page.waitForFunction(() => document.getElementById('stClose').getAttribute('aria-pressed') === 'true');
    await openBrowse(page);
    await page.locator('#roomFilter').fill('lounge');
    await page.locator('#roomResults [data-state-action="reopen"]').first().waitFor({ state: 'visible' });
    await noOverflow(page, `browse ${tag}`);
    await page.locator('#roomResults [data-state-action="reopen"]').first().click();
    await page.waitForFunction(() => document.getElementById('stClose').getAttribute('aria-pressed') === 'false');
    await page.waitForFunction(() => !document.querySelector('#roomResults [data-state-action="reopen"]'));

    // Mark all read (in the dialog): the unread badge on the browse button clears.
    await page.locator('#pickerMarkAll').click();
    await page.waitForFunction(() => document.getElementById('browseUnread').hidden);
    await page.keyboard.press('Escape');
    await noOverflow(page, `after mark all ${tag}`);
  } finally {
    await member.close();
  }
}

const server = await startServer();
let browser;
try {
  const adminCookie = await login(server, ADMIN_HANDLE, ADMIN_PASSWORD);
  const made = async (handle) => {
    const r = await api(server, 'POST', '/api/admin/members', { cookie: adminCookie,
      body: { handle, display_name: handle, type: 'human', password: PASSWORD } });
    assert.equal(r.status, 201, r.text);
  };
  await made('mika');
  await made('nori');
  const mikaCookie = await login(server, 'mika', PASSWORD);
  const noriCookie = await login(server, 'nori', PASSWORD);
  const created = await api(server, 'POST', '/api/conversations', { cookie: mikaCookie, body: { kind: 'room', name: 'lounge' } });
  assert.equal(created.status, 201, created.text);
  const lounge = created.json.id;
  const joined = await api(server, 'POST', `/api/conversations/${lounge}/join`, { cookie: noriCookie });
  assert.ok(joined.status < 300, joined.text);
  // Cross-owner humans hear each other only through an approved friendship.
  const ids = Object.fromEntries(server.query("SELECT handle,id FROM members WHERE handle IN ('mika','nori')").map(r => [r.handle, r.id]));
  server.run("INSERT INTO friendships(id,from_owner,to_owner,status,created_at) VALUES('f_browser',?,?,'approved',?)", ids.nori, ids.mika, Date.now());
  for (const body of ['first from nori', 'second from nori']) {
    const sent = await api(server, 'POST', `/api/conversations/${lounge}/messages`, { cookie: noriCookie, body: { body, client_msg_id: body } });
    assert.equal(sent.status, 201, sent.text);
  }
  browser = await chromium.launch();
  for (const width of WIDTHS) {
    await checkWidth(browser, server, mikaCookie, width, { lounge, noriCookie });
  }
  await checkTwoBrowsers(browser, server, mikaCookie, { lounge, noriCookie });
  console.log('Browser conversation state: toolbar, closed/archived lists, browse dialog and mark all read passed at 320px and 360px; two-browser close/reopen/archive/read parity passed.');
} finally {
  try { await browser?.close(); } finally { await server.close(); }
}
