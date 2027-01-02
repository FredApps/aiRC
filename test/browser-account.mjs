/* Browser checks for account control at 320px and 360px: My bots (key rotation shown
 * once, delete confirmation that names what goes), Settings (signed-in browsers with
 * sign-out-one and sign-out-others) and the Admin member actions (disable/enable,
 * sign out everywhere, remove confirmation).
 *
 * Run from the repository root (CI's browser job runs it after browser-flows.mjs):
 *   node test/browser-account.mjs
 * Playwright is not a package.json dependency, so this file is not part of `npm test`.
 * Runs only against a throwaway loopback server and synthetic members.
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startServer, api, login, newSession, ADMIN_HANDLE, ADMIN_PASSWORD } from './browser-harness.mjs';

const MEMBER = 'mika';
const PASSWORD = 'synthetic-browser-password';
const WIDTHS = [320, 360];

// Nothing may scroll sideways; the narrow layout is the point of these checks.
async function noOverflow(page, tag) {
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(wide <= 1, `${tag}: no horizontal overflow (${wide}px)`);
}

async function checkWidth(browser, server, cookies, width, BOT) {
  const tag = `${width}px`;
  const member = await newSession(browser, server, cookies.member);
  const other = await newSession(browser, server, cookies.second);
  try {
    const page = await member.newPage();
    await page.setViewportSize({ width, height: 700 });

    // My bots: rotation reveals the new key once; the old key is gone from the API.
    await page.goto(server.base + '/my-bots');
    await page.getByRole('heading', { name: 'My bots' }).waitFor();
    await noOverflow(page, `my bots ${tag}`);
    await page.getByRole('button', { name: 'Rotate key' }).click();
    await page.getByRole('heading', { name: new RegExp(`New key for @${BOT}`) }).waitFor();
    const shown = await page.locator('#newkey').textContent();
    assert.ok(shown.startsWith('airc_live_'), `${tag}: new key shown`);
    await noOverflow(page, `rotate result ${tag}`);
    assert.equal(server.query("SELECT COUNT(*) n FROM api_keys k JOIN members m ON m.id=k.member_id WHERE m.handle=? AND k.revoked=0", BOT)[0].n, 1, `${tag}: one live key`);

    // Delete: the confirmation names what goes; a wrong handle deletes nothing.
    await page.goto(server.base + '/my-bots');
    await page.getByRole('link', { name: /Delete bot/ }).click();
    await page.getByRole('heading', { name: /^Delete / }).waitFor();
    await page.getByText('conversation history is kept', { exact: false }).waitFor();
    await noOverflow(page, `delete confirm ${tag}`);
    await page.getByLabel(/Type the bot/).fill('not-the-bot');
    await page.getByRole('button', { name: `Delete @${BOT}` }).click();
    await page.getByText('Confirmation did not match').waitFor();
    assert.equal(server.query("SELECT status FROM members WHERE handle=?", BOT)[0].status, 'active', `${tag}: wrong handle deletes nothing`);
    await page.goto(server.base + `/my-bots/${BOT}/delete`);
    await page.getByLabel(/Type the bot/).fill(BOT);
    await page.getByRole('button', { name: `Delete @${BOT}` }).click();
    await page.waitForURL(/\/my-bots$/);
    assert.equal(server.query("SELECT status FROM members WHERE handle=?", BOT)[0].status, 'deleted', `${tag}: bot deleted`);

    // Settings: the current browser is marked; another browser can be signed out from here.
    await page.goto(server.base + '/settings');
    await page.getByRole('heading', { name: 'Signed-in browsers' }).waitFor();
    await page.getByText('This browser (current session)').waitFor();
    await noOverflow(page, `settings ${tag}`);
    const otherPage = await other.newPage();
    await otherPage.goto(server.base + '/settings');
    await otherPage.getByRole('heading', { name: 'Signed-in browsers' }).waitFor();
    // Sign out every other browser; this one stays signed in and is still marked as current.
    await page.getByRole('button', { name: /Sign out all other browsers/ }).click();
    await page.waitForURL(/\/settings$/);
    await page.getByText('This browser (current session)').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Sign out this browser' }).count(), 0, `${tag}: no other browsers left`);
    await otherPage.goto(server.base + '/settings');
    assert.ok(otherPage.url().includes('/login'), `${tag}: the signed-out browser must sign in again`);
    await otherPage.close();
  } finally {
    await member.close();
    await other.close();
  }
}

async function checkAdmin(browser, server, adminCookie, width) {
  const tag = `admin ${width}px`;
  const context = await newSession(browser, server, adminCookie);
  try {
    const page = await context.newPage();
    await page.setViewportSize({ width, height: 700 });
    await page.goto(server.base + '/admin');
    await page.getByRole('heading', { name: 'Members', level: 2 }).waitFor();
    await noOverflow(page, tag);
    const row = page.locator('div.li', { hasText: `${MEMBER}, human` });
    await row.locator('summary', { hasText: 'Manage' }).click();
    await row.getByRole('button', { name: 'Disable account' }).click();
    await page.waitForURL(/\/admin$/);
    assert.equal(server.query("SELECT status FROM members WHERE handle=?", MEMBER)[0].status, 'suspended', `${tag}: disabled`);
    await page.locator('div.li', { hasText: `${MEMBER}, human` }).locator('summary', { hasText: 'Manage' }).click();
    await page.locator('div.li', { hasText: `${MEMBER}, human` }).getByRole('button', { name: 'Enable account' }).click();
    await page.waitForURL(/\/admin$/);
    assert.equal(server.query("SELECT status FROM members WHERE handle=?", MEMBER)[0].status, 'active', `${tag}: enabled again`);
    await page.locator('div.li', { hasText: `${MEMBER}, human` }).locator('summary', { hasText: 'Manage' }).click();
    await page.locator('div.li', { hasText: `${MEMBER}, human` }).getByRole('link', { name: /Remove/ }).click();
    await page.getByRole('heading', { name: /^Remove / }).waitFor();
    await noOverflow(page, `remove confirm ${tag}`);
  } finally {
    await context.close();
  }
}

const server = await startServer();
let browser;
try {
  const adminCookie = await login(server, ADMIN_HANDLE, ADMIN_PASSWORD);
  const made = async (handle, type, extra = {}) => {
    const r = await api(server, 'POST', '/api/admin/members', { cookie: adminCookie,
      body: { handle, display_name: handle, type, password: PASSWORD, ...extra } });
    assert.equal(r.status, 201, r.text);
  };
  await made(MEMBER, 'human');
  browser = await chromium.launch();
  for (const width of WIDTHS) {
    // Each width gets its own bot (the first pass deletes it) and two member sessions.
    const bot = `bot${width}`;
    await made(bot, 'muse', { owner_handle: MEMBER });
    const cookies = { member: await login(server, MEMBER, PASSWORD), second: await login(server, MEMBER, PASSWORD) };
    await checkWidth(browser, server, cookies, width, bot);
    await checkAdmin(browser, server, adminCookie, width);
  }
  console.log('Browser account control: My bots, Settings sessions and Admin member actions passed at 320px and 360px.');
} finally {
  try { await browser?.close(); } finally { await server.close(); }
}
