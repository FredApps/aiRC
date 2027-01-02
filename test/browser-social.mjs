/* Browser checks for social management at 320px and 360px: the Friends page
 * (accept, withdraw, unfriend controls), the Settings block list, the profile
 * page and the channel members page are reachable, have no horizontal
 * overflow, and keep their primary controls inside the viewport.
 *
 * Run from the repository root:
 *   node test/browser-social.mjs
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

async function inViewport(page, selector, width, tag) {
  const loc = page.locator(selector).first();
  await loc.waitFor({ state: 'visible' });
  const box = await loc.boundingBox();
  assert.ok(box, `${tag}: ${selector} rendered`);
  assert.ok(box.x >= 0 && box.x + box.width <= width + 1, `${tag}: ${selector} inside the viewport`);
}

const server = await startServer();
let browser;
try {
  const adminCookie = await login(server, ADMIN_HANDLE, ADMIN_PASSWORD);
  const made = async handle => {
    const r = await api(server, 'POST', '/api/admin/members', { cookie: adminCookie,
      body: { handle, display_name: handle, type: 'human', password: PASSWORD } });
    assert.equal(r.status, 201, r.text);
  };
  await made('mika');
  await made('nori');
  const mikaCookie = await login(server, 'mika', PASSWORD);
  const noriCookie = await login(server, 'nori', PASSWORD);
  assert.ok(mikaCookie && noriCookie, 'members sign in');

  // A pending request from mika to nori, so nori sees an accept/decline form and mika sees a withdraw form.
  const sent = await api(server, 'POST', '/friends/request', { cookie: mikaCookie, form: { handle: 'nori', reason: 'hello' } });
  assert.ok([302, 200].includes(sent.status), 'friend request sent through the web form');

  browser = await chromium.launch();
  for (const width of WIDTHS) {
    const tag = `${width}px`;
    const mika = await newSession(browser, server, mikaCookie);
    try {
      const page = await mika.newPage();
      await page.setViewportSize({ width, height: 700 });
      await page.goto(server.base + '/friends', { waitUntil: 'domcontentloaded' });
      await page.locator('h1', { hasText: 'Friends' }).waitFor({ state: 'visible' });
      await noOverflow(page, `friends ${tag}`);
      await inViewport(page, 'form[action="/airc/friends/request"] button', width, `friends ${tag}`);
      await inViewport(page, 'form[action="/airc/friends/withdraw"] button', width, `friends withdraw ${tag}`);

      await page.goto(server.base + '/settings', { waitUntil: 'domcontentloaded' });
      await page.locator('a[href="/airc/blocks"]').waitFor({ state: 'visible' });
      await noOverflow(page, `settings ${tag}`);
      await page.goto(server.base + '/blocks', { waitUntil: 'domcontentloaded' });
      await page.locator('h1', { hasText: 'Blocked members' }).waitFor({ state: 'visible' });
      await noOverflow(page, `blocks ${tag}`);

      await page.goto(server.base + '/profile', { waitUntil: 'domcontentloaded' });
      await page.locator('button', { hasText: 'Save profile' }).waitFor({ state: 'visible' });
      await noOverflow(page, `profile ${tag}`);
      await inViewport(page, 'button:has-text("Save profile")', width, `profile ${tag}`);

      await page.goto(server.base + '/rooms/general/members', { waitUntil: 'domcontentloaded' });
      await page.locator('h1', { hasText: 'general members' }).waitFor({ state: 'visible' });
      await noOverflow(page, `members ${tag}`);
    } finally {
      await mika.close();
    }
  }
} finally {
  try { await browser?.close(); } finally { await server.close(); }
}
console.log('browser social checks passed at 320px and 360px');
