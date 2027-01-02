/* Browser checks at the mid-width breakpoints: 481px (just above the 480px phone-landscape
 * theme breakpoint), 820px (last width of the chat's narrow layout) and 821px (first desktop width).
 *
 * For each width: the bottom/side navigation rail fits without overlap, Tab reaches every rail
 * cell in order with a visible focus outline, the chat header tools keep a visible focus outline,
 * the chat layout switches exactly at 820/821px, and no page scrolls horizontally.
 *
 * Run from the repository root (same setup as browser-nav.mjs):
 *   node test/browser-breakpoints.mjs
 * Playwright is not a package.json dependency, so this file is not part of `npm test`.
 * Runs only against a throwaway loopback server and synthetic users.
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startServer, api, login, newSession, ADMIN_HANDLE, ADMIN_PASSWORD } from './browser-harness.mjs';

const MEMBER_HANDLE = 'tess';
const MEMBER_PASSWORD = 'synthetic-breakpoint-password';
const WIDTHS = [481, 820, 821];
const memberCells = ['Home', 'Chat', 'Canvas', 'Bots', 'Friends', 'Connections', 'You: settings'];

// Tab from the start of the page until the wanted element has focus (bounded).
async function tabTo(page, predicate, limit = 40) {
  for (let i = 0; i < limit; i++) {
    await page.keyboard.press('Tab');
    if (await page.evaluate(predicate)) return true;
  }
  return false;
}

function outlineOf(page, selector) {
  return page.evaluate(sel => {
    const el = document.querySelector(sel);
    const style = getComputedStyle(el);
    return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) };
  }, selector);
}

async function checkWidth(browser, server, cookie, width) {
  const tag = `member @${width}px`;
  const context = await newSession(browser, server, cookie);
  try {
    const page = await context.newPage();
    await page.setViewportSize({ width, height: 700 });

    // Navigation rail: every cell rendered, inside the viewport, pairwise non-overlapping.
    await page.goto(server.base + '/overview');
    const rail = page.getByRole('navigation', { name: 'aiRC' });
    const cells = rail.locator('a');
    assert.deepEqual(await cells.evaluateAll(els => els.map(el => el.getAttribute('aria-label'))), memberCells, tag + ' rail cells');
    const boxes = [];
    for (let i = 0; i < memberCells.length; i++) {
      const box = await cells.nth(i).boundingBox();
      assert(box && box.width > 0 && box.height > 0, `${tag} ${memberCells[i]} is rendered`);
      assert(box.x >= -0.5 && box.x + box.width <= width + 0.5, `${tag} ${memberCells[i]} stays inside the viewport`);
      boxes.push(box);
    }
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      const apart = a.x + a.width <= b.x + 0.5 || b.x + b.width <= a.x + 0.5 || a.y + a.height <= b.y + 0.5 || b.y + b.height <= a.y + 0.5;
      assert(apart, `${tag} ${memberCells[i]} and ${memberCells[j]} do not overlap`);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, tag + ' overview: no horizontal scroll');

    // Keyboard: Tab reaches each rail cell in order, and the focused cell has a visible outline.
    await page.evaluate(() => document.activeElement?.blur());
    const tabbed = [];
    for (let i = 0; i < memberCells.length; i++) {
      await page.keyboard.press('Tab');
      tabbed.push(await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null));
    }
    assert.deepEqual(tabbed, memberCells, tag + ' Tab reaches every rail cell in order');
    const railOutline = await page.evaluate(() => {
      const style = getComputedStyle(document.activeElement);
      return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) };
    });
    assert(railOutline.style !== 'none' && railOutline.width >= 2, tag + ' rail focus has a visible outline');

    // Chat layout: the narrow layout (no Workspace/Focus switch, sidebar hidden) applies up to and including 820px.
    await page.goto(server.base + '/chat');
    // Attached, not visible: the browse button is hidden at desktop widths, and the visibility checks below assert that.
    await page.locator('#browseBtn').waitFor({ state: 'attached' });
    const narrow = width <= 820;
    assert.equal(await page.locator('#layout-workspace').isVisible(), !narrow, tag + ' workspace/focus switch shown only on desktop widths');
    assert.equal(await page.locator('#browseBtn').isVisible(), narrow, tag + ' browse button shown only in the narrow layout');
    assert.equal(await page.locator('.sidebar').isVisible(), !narrow, tag + ' sidebar shown only on desktop widths');
    // A fresh member has only the default board and general: the chat says how to start a channel.
    // The hint sits in the sidebar, so it is visible only on desktop widths.
    const hint = page.locator('.empty-hint');
    await hint.waitFor({ state: 'attached' });
    assert.match(await hint.textContent(), /No channels or direct messages yet/, tag + ' chat empty state names the next step');
    assert.equal(await hint.isVisible(), !narrow, tag + ' chat empty state visible only on desktop widths');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, tag + ' chat: no horizontal scroll');

    // Chat header tools: reachable by Tab and showing a visible focus outline.
    assert(await tabTo(page, () => document.activeElement?.id === 'searchBtn', 60), tag + ' Tab reaches the search button');
    const toolOutline = await outlineOf(page, '#searchBtn');
    assert(toolOutline.style !== 'none' && toolOutline.width >= 2, tag + ' search button has a visible focus outline');

    console.log(`  ${tag}: rail, Tab order, focus outline and chat layout passed`);
  } finally {
    await context.close();
  }
}

const server = await startServer();
let browser;
try {
  const admin = await login(server, ADMIN_HANDLE, ADMIN_PASSWORD);
  const created = await api(server, 'POST', '/api/admin/members', { cookie: admin,
    body: { handle: MEMBER_HANDLE, display_name: 'Synthetic breakpoint', type: 'human', password: MEMBER_PASSWORD } });
  assert.equal(created.status, 201, created.text);
  const member = await login(server, MEMBER_HANDLE, MEMBER_PASSWORD);
  browser = await chromium.launch();
  for (const width of WIDTHS) await checkWidth(browser, server, member, width);
  console.log('Browser breakpoints: rail, Tab order, focus outline and chat layout passed at 481px, 820px and 821px.');
} finally {
  try { await browser?.close(); } finally { await server.close(); }
}
