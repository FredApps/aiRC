/* Browser checks for the bottom navigation rail on narrow screens (320px and 360px).
 *
 * Covers a synthetic member and the synthetic admin: every cell must fit without
 * overlapping its neighbours, each label must fit or be truncated with a full
 * accessible name, Friends / Connections / Admin-or-You must be reachable by Tab in
 * order, Enter must activate one of them, and a real click must navigate.
 *
 * Run from the repository root (CI's browser job does this after browser-smoke.mjs):
 *   npm install --no-save --package-lock=false --ignore-scripts playwright@1.56.1
 *   node node_modules/playwright/cli.js install --with-deps chromium
 *   node test/browser-nav.mjs
 * Playwright is not a package.json dependency, so this file is not part of `npm test`.
 * Runs only against a throwaway loopback server and synthetic users.
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startServer, api, login, newSession, ADMIN_HANDLE, ADMIN_PASSWORD } from './browser-harness.mjs';

const MEMBER_HANDLE = 'mika';
const MEMBER_PASSWORD = 'synthetic-member-password';
const WIDTHS = [320, 360];

const memberCells = ['Home', 'Chat', 'Canvas', 'Bots', 'Friends', 'Connections', 'You: settings'];
const adminCells = ['Home', 'Chat', 'Canvas', 'Bots', 'Friends', 'Connections', 'Admin', 'You: settings'];

// Reads every cell's geometry and label state in one pass inside the page.
const measure = cells => cells.evaluateAll(els => els.map(el => {
  const label = el.querySelector('.lbl');
  const style = getComputedStyle(label);
  const shown = [...label.children].find(child => getComputedStyle(child).display !== 'none') || label;
  // The label box itself can grow past its cell (flex content sizing), so compare its rendered box with the cell.
  const cell = el.getBoundingClientRect();
  const box = label.getBoundingClientRect();
  return {
    name: el.getAttribute('aria-label'),
    title: el.getAttribute('title'),
    text: shown.textContent.trim(),
    fontSize: parseFloat(style.fontSize),
    inside: box.left >= cell.left - 0.5 && box.right <= cell.right + 0.5,
    fits: label.scrollWidth <= label.clientWidth + 0.5,
    ellipsis: style.textOverflow === 'ellipsis' && style.overflow === 'hidden',
  };
}));

async function checkRail(browser, server, cookie, { role, width }) {
  const expected = role === 'admin' ? adminCells : memberCells;
  const context = await newSession(browser, server, cookie);
  try {
    const page = await context.newPage();
    await page.setViewportSize({ width, height: 640 });
    await page.goto(server.base + '/overview');
    const tag = `${role} @${width}px`;
    const rail = page.getByRole('navigation', { name: 'aiRC' });
    const cells = rail.locator('a');

    // Cells are exactly the sections this role may see, none hidden.
    assert.deepEqual(await cells.evaluateAll(els => els.map(el => el.getAttribute('aria-label'))), expected, tag + ' cells');

    // Geometry: inside the viewport, no horizontal page overflow, pairwise non-overlapping.
    const railBox = await rail.boundingBox();
    assert(railBox && railBox.x >= 0 && railBox.x + railBox.width <= width + 0.5, tag + ' rail fits the viewport');
    const boxes = [];
    for (let i = 0; i < expected.length; i++) {
      const box = await cells.nth(i).boundingBox();
      assert(box && box.width > 0 && box.height > 0, `${tag} ${expected[i]} is rendered`);
      assert(box.x >= 0 && box.x + box.width <= width + 0.5, `${tag} ${expected[i]} stays inside the viewport`);
      boxes.push(box);
    }
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      const apart = a.x + a.width <= b.x + 0.5 || b.x + b.width <= a.x + 0.5;
      assert(apart, `${tag} ${expected[i]} and ${expected[j]} do not overlap`);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, tag + ' no horizontal page scroll');

    // Labels: readable size; either fully fitted, or truncated with an ellipsis and a full accessible name.
    const labels = await measure(cells);
    const truncated = [];
    for (const label of labels) {
      assert(label.fontSize >= 10, `${tag} ${label.name} label is at least 10px`);
      assert(label.inside, `${tag} ${label.name} label stays inside its cell`);
      if (!label.fits) {
        assert(label.ellipsis, `${tag} ${label.name} truncation uses an ellipsis`);
        assert(label.title === label.name, `${tag} ${label.name} keeps its full title`);
        truncated.push(`${label.name} shows "${label.text}"`);
      }
    }
    if (truncated.length) console.log(`  ${tag}: truncated (full name in aria-label and title): ${truncated.join('; ')}`);

    // Keyboard: the first Tab stops are the rail cells in order, and the focused cell shows a visible outline.
    await page.evaluate(() => document.activeElement?.blur());
    const tabbed = [];
    for (let i = 0; i < expected.length; i++) {
      await page.keyboard.press('Tab');
      tabbed.push(await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null));
    }
    assert.deepEqual(tabbed, expected, tag + ' Tab reaches every cell in order');
    const outline = await page.evaluate(() => {
      const style = getComputedStyle(document.activeElement);
      return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) };
    });
    assert(outline.style !== 'none' && outline.width >= 2, tag + ' keyboard focus has a visible outline');

    // Enter on a keyboard-focused cell navigates.
    await page.goto(server.base + '/overview');
    for (let i = 0; i < expected.indexOf('Friends') + 1; i++) await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Friends', tag + ' focus on Friends');
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/airc\/friends$/);

    // Real pointer clicks navigate to Friends, Connections and Admin-or-You. Playwright refuses to click an obscured target.
    const targets = [['Friends', '/airc/friends'], ['Connections', '/airc/connections'], ['You: settings', '/airc/settings']];
    if (role === 'admin') targets.push(['Admin', '/airc/admin']);
    for (const [name, pathname] of targets) {
      await page.goto(server.base + '/overview');
      await rail.getByRole('link', { name, exact: true }).click();
      await page.waitForURL(url => new URL(url).pathname === pathname, { timeout: 10000 });
    }
    console.log(`  ${tag}: ${expected.length} cells fit without overlap; Tab order, Enter and clicks passed`);
  } finally {
    await context.close();
  }
}

const server = await startServer();
let browser;
try {
  const adminCookie = await login(server, ADMIN_HANDLE, ADMIN_PASSWORD);
  const created = await api(server, 'POST', '/api/admin/members', { cookie: adminCookie,
    body: { handle: MEMBER_HANDLE, display_name: 'Synthetic member', type: 'human', password: MEMBER_PASSWORD } });
  assert.equal(created.status, 201, created.text);
  const memberCookie = await login(server, MEMBER_HANDLE, MEMBER_PASSWORD);
  browser = await chromium.launch();
  for (const width of WIDTHS) {
    await checkRail(browser, server, memberCookie, { role: 'member', width });
    await checkRail(browser, server, adminCookie, { role: 'admin', width });
  }
  console.log('Browser nav: member and admin bottom rails at 320px and 360px passed.');
} finally {
  try { await browser?.close(); } finally { await server.close(); }
}
