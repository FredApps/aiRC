/* Browser checks for chat message actions, in-conversation search and shared files at 320px and 360px.
 *
 * Covers a synthetic member (mika) and a second synthetic member (pia): reply with quoted context,
 * edit and delete of her own message (and no such controls on pia's), search scoped to the open
 * conversation with a widen toggle, jump-to-message from search and from the shared-files list,
 * and geometry (no horizontal scroll, composer and send button inside the viewport).
 *
 * Run from the repository root (same setup as browser-nav.mjs):
 *   node test/browser-chat.mjs
 * Playwright is not a package.json dependency, so this file is not part of `npm test`.
 * Runs only against a throwaway loopback server and synthetic users.
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startServer, api, login, newSession, ADMIN_HANDLE, ADMIN_PASSWORD } from './browser-harness.mjs';

const PASSWORD = 'synthetic-chat-password';
const WIDTHS = [320, 360];

// Geometry for one element: fully inside the viewport horizontally.
async function insideViewport(locator, width) {
  const box = await locator.boundingBox();
  return !!box && box.x >= -0.5 && box.x + box.width <= width + 0.5;
}

async function checkChat(browser, server, cookie, { width, room, tag }) {
  const context = await newSession(browser, server, cookie);
  try {
    const page = await context.newPage();
    await page.setViewportSize({ width, height: 700 });
    await page.goto(server.base + '/chat?c=' + encodeURIComponent(room));
    await page.locator('#log article', { hasText: 'needle from pia' }).first().waitFor({ timeout: 15000 });
    const piaMsg = page.locator('#log article', { hasText: 'needle from pia' }).first();

    // Layout: no page-level horizontal scroll; the composer and send button stay on screen.
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, tag + ' no horizontal scroll');
    assert(await insideViewport(page.locator('#send'), width), tag + ' send button inside the viewport');
    assert(await insideViewport(page.locator('#box'), width), tag + ' composer inside the viewport');

    // Others' messages: reply only, no edit or delete.
    assert.equal(await piaMsg.locator('[data-msg-action="edit"], [data-msg-action="delete"]').count(), 0, tag + ' no edit or delete on another member\'s message');
    assert.equal(await piaMsg.locator('[data-msg-action="reply"]').count(), 1, tag + ' reply is offered on another member\'s message');

    // Reply: the composer says what is being replied to, the sent reply quotes the parent, and the mode clears.
    await piaMsg.locator('[data-msg-action="reply"]').click();
    assert.equal(await page.locator('#composeMode').isVisible(), true, tag + ' reply mode shown');
    assert.match(await page.locator('#composeModeText').textContent(), /Replying to Synthetic two/, tag + ' reply mode names the author');
    await page.locator('#box').fill('replying to pia');
    await page.keyboard.press('Enter');
    const quoted = page.locator('#log article', { hasText: 'replying to pia' }).first();
    await quoted.waitFor({ timeout: 15000 });
    assert.equal(await quoted.locator('.quote').count(), 1, tag + ' the reply shows quoted context');
    assert.match(await quoted.locator('.quote').textContent(), /needle from pia/, tag + ' the quote carries the parent text');
    assert.equal(await page.locator('#composeMode').isVisible(), false, tag + ' reply mode clears after sending');

    // Edit own message: the text loads into the composer, saves in place, and shows the edited marker.
    await page.locator('#box').fill('first draft');
    await page.keyboard.press('Enter');
    const mine = page.locator('#log article', { hasText: 'first draft' }).first();
    await mine.waitFor({ timeout: 15000 });
    await mine.locator('[data-msg-action="edit"]').click();
    assert.equal(await page.locator('#box').inputValue(), 'first draft', tag + ' edit loads the text');
    assert.equal(await page.locator('#composeMode').isVisible(), true, tag + ' edit mode shown');
    // Escape cancels and restores the composer draft (empty here).
    await page.locator('#box').press('Escape');
    assert.equal(await page.locator('#composeMode').isVisible(), false, tag + ' Escape cancels edit mode');
    assert.equal(await page.locator('#box').inputValue(), '', tag + ' cancel restores the draft');
    await mine.locator('[data-msg-action="edit"]').click();
    await page.locator('#box').fill('final text');
    await page.keyboard.press('Enter');
    const edited = page.locator('#log article', { hasText: 'final text' }).first();
    await edited.locator('.edited').waitFor({ timeout: 15000 });
    assert.equal(await page.locator('#box').inputValue(), '', tag + ' composer clears after saving the edit');

    // Delete own message: confirmed, then a tombstone with no body or actions.
    const deletedId = await edited.getAttribute('data-message-id');
    page.once('dialog', dialog => dialog.accept());
    await edited.locator('[data-msg-action="delete"]').click();
    // Wait for this message's own tombstone. The lounge is shared by both widths, so an earlier pass's tombstone must not satisfy the wait.
    await page.locator(`#log article[data-message-id="${deletedId}"]`, { hasText: 'Message deleted' }).waitFor({ timeout: 15000 });
    assert.equal(await page.locator('#log article', { hasText: 'final text' }).count(), 0, tag + ' deleted text is gone');

    // Search scoped to this conversation: a match in another conversation is not shown until the toggle is cleared.
    await page.locator('#searchBtn').click();
    assert.equal(await page.locator('#searchScope').isChecked(), true, tag + ' scope defaults to this conversation');
    await page.locator('#roomFilter').fill('needle');
    await page.locator('#roomFilter').press('Enter');
    await page.locator('#messageResults .search-result').first().waitFor({ timeout: 15000 });
    let results = await page.locator('#messageResults .search-result').allTextContents();
    assert(results.some(t => t.includes('needle from pia')), tag + ' scoped search finds the lounge message');
    assert(!results.some(t => t.includes('needle in garden')), tag + ' scoped search hides the other conversation');
    assert(await insideViewport(page.locator('#roomFilter'), width), tag + ' search field inside the viewport');
    await page.locator('#searchScope').uncheck();
    await page.locator('#roomFilter').press('Enter');
    await page.waitForFunction(() => [...document.querySelectorAll('#messageResults .search-result')].some(b => b.textContent.includes('needle in garden')));
    results = await page.locator('#messageResults .search-result').allTextContents();
    assert(results.some(t => t.includes('needle in garden')), tag + ' widened search reaches the other conversation');
    await page.locator('#searchScope').check();
    await page.locator('#roomFilter').press('Enter');
    await page.locator('#messageResults .search-result', { hasText: 'needle from pia' }).first().click();
    await page.locator('#log [data-message-id]').first().waitFor();
    assert.equal(await page.locator('#chatDialog').evaluate(d => d.open), false, tag + ' jumping closes the search dialog');

    // Shared files: the lounge's attachment is listed, and "Show in chat" scrolls to its message.
    await page.locator('#galleryBtn').click();
    const item = page.locator('#galleryList .gallery-item', { hasText: 'shared-notes.txt' }).first();
    await item.waitFor({ timeout: 15000 });
    assert(await insideViewport(item, width), tag + ' shared-file row inside the viewport');
    await item.locator('[data-jump-message]').click();
    await page.locator('#log article', { hasText: 'needle from pia' }).first().waitFor();
    assert.equal(await page.locator('#chatDialog').evaluate(d => d.open), false, tag + ' Show in chat closes the dialog');

    // Keyboard: the message actions are reachable by Tab and show a visible focus ring.
    // A keypress first, so the programmatic focus is keyboard-initiated and matches :focus-visible.
    await page.keyboard.press('Shift+Tab');
    await piaMsg.locator('[data-msg-action="reply"]').focus();
    const outline = await piaMsg.locator('[data-msg-action="reply"]').evaluate(el => ({ style: getComputedStyle(el).outlineStyle, width: parseFloat(getComputedStyle(el).outlineWidth) }));
    assert(outline.style !== 'none' && outline.width >= 1, tag + ' reply action has a focus outline');

    console.log(`  ${tag}: reply, edit, delete, scoped search, shared files and geometry passed`);
  } finally {
    await context.close();
  }
}

const server = await startServer();
let browser;
try {
  const admin = await login(server, ADMIN_HANDLE, ADMIN_PASSWORD);
  for (const [handle, name] of [['mika', 'Synthetic one'], ['pia', 'Synthetic two']]) {
    const created = await api(server, 'POST', '/api/admin/members', { cookie: admin,
      body: { handle, display_name: name, type: 'human', password: PASSWORD } });
    assert.equal(created.status, 201, created.text);
  }
  const mika = await login(server, 'mika', PASSWORD);
  const pia = await login(server, 'pia', PASSWORD);

  const lounge = (await api(server, 'POST', '/api/conversations', { cookie: mika, body: { kind: 'room', name: 'lounge' } })).json.id;
  const garden = (await api(server, 'POST', '/api/conversations', { cookie: mika, body: { kind: 'room', name: 'garden' } })).json.id;
  for (const cid of [lounge, garden]) {
    const joined = await api(server, 'POST', `/api/conversations/${cid}/join`, { cookie: pia, body: {} });
    assert.ok(joined.status < 300, joined.text);
  }
  const seed = (cookie, cid, body, extra = {}) => api(server, 'POST', `/api/conversations/${cid}/messages`,
    { cookie, body: { body, client_msg_id: 'seed-' + Math.random().toString(36).slice(2), ...extra } });
  let r = await seed(pia, lounge, 'needle from pia', { attachments: [{ filename: 'shared-notes.txt', mime: 'text/plain', data_base64: Buffer.from('notes').toString('base64') }] });
  assert.equal(r.status, 201, r.text);
  r = await seed(pia, garden, 'needle in garden');
  assert.equal(r.status, 201, r.text);

  browser = await chromium.launch();
  for (const width of WIDTHS) {
    await checkChat(browser, server, mika, { width, room: lounge, tag: `mika @${width}px` });
  }
  console.log('Browser chat: reply, edit, delete, scoped search, shared files passed at 320px and 360px.');
} finally {
  try { await browser?.close(); } finally { await server.close(); }
}
