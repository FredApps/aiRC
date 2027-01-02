/* Browser form actions for social management at 320px and 360px: the real
 * Friends approve and unfriend forms, the block form on a member page, and the
 * profile form (including an invalid save that must leave the rename unapplied).
 * Each action is submitted through the page and checked in the isolated
 * database, and each page is checked for horizontal overflow and visible
 * primary controls.
 *
 * Run from the repository root:
 *   node test/browser-social-actions.mjs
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

async function submit(page, selector, waitFor) {
  await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator(selector).first().click()]);
  if (waitFor) await page.locator(waitFor).first().waitFor({ state: 'visible' });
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
  const friendship = (a, b) => server.query(
    `SELECT f.status FROM friendships f JOIN members x ON x.id=f.from_owner JOIN members y ON y.id=f.to_owner
     WHERE (x.handle=? AND y.handle=?) OR (x.handle=? AND y.handle=?) ORDER BY f.created_at DESC LIMIT 1`, a, b, b, a)[0]?.status;

  browser = await chromium.launch();
  for (const width of WIDTHS) {
    const tag = `${width}px`;
    const ann = `ann${width}`, ben = `ben${width}`, cat = `cat${width}`;
    await made(ann); await made(ben); await made(cat);
    const annCookie = await login(server, ann, PASSWORD);
    const benCookie = await login(server, ben, PASSWORD);
    const catCookie = await login(server, cat, PASSWORD);

    // Approve through the real Friends form.
    let sent = await api(server, 'POST', '/friends/request', { cookie: annCookie, form: { handle: ben, reason: 'hi' } });
    assert.ok([302, 200].includes(sent.status), 'request sent');
    const benCtx = await newSession(browser, server, benCookie);
    try {
      const page = await benCtx.newPage();
      await page.setViewportSize({ width, height: 700 });
      await page.goto(server.base + '/friends', { waitUntil: 'domcontentloaded' });
      await page.locator('h1', { hasText: 'Friends' }).waitFor({ state: 'visible' });
      await noOverflow(page, `friends approve ${tag}`);
      await inViewport(page, 'form[action="/airc/friends/respond"] button[name="approve"][value="1"]', width, `approve ${tag}`);
      await submit(page, 'form[action="/airc/friends/respond"] button[name="approve"][value="1"]', 'h1:has-text("Friends")');
      assert.equal(friendship(ann, ben), 'approved', 'approve through the form makes the friendship');
    } finally { await benCtx.close(); }

    // Unfriend through the real Friends form.
    const annCtx = await newSession(browser, server, annCookie);
    try {
      const page = await annCtx.newPage();
      await page.setViewportSize({ width, height: 700 });
      await page.goto(server.base + '/friends', { waitUntil: 'domcontentloaded' });
      await page.locator('h1', { hasText: 'Friends' }).waitFor({ state: 'visible' });
      await inViewport(page, 'form[action="/airc/friends/unfriend"] button', width, `unfriend ${tag}`);
      await submit(page, 'form[action="/airc/friends/unfriend"] button', 'h1:has-text("Friends")');
      assert.equal(friendship(ann, ben), 'ended', 'unfriend through the form ends the friendship');
      await noOverflow(page, `friends unfriend ${tag}`);
    } finally { await annCtx.close(); }

    // Renew the request, approve it, then block through the member page form.
    sent = await api(server, 'POST', '/friends/request', { cookie: annCookie, form: { handle: ben } });
    assert.ok([302, 200].includes(sent.status), 'renewed request sent');
    {
      const ctx = await newSession(browser, server, benCookie);
      try {
        const page = await ctx.newPage();
        await page.setViewportSize({ width, height: 700 });
        await page.goto(server.base + '/friends', { waitUntil: 'domcontentloaded' });
        await submit(page, 'form[action="/airc/friends/respond"] button[name="approve"][value="1"]', 'h1:has-text("Friends")');
        assert.equal(friendship(ann, ben), 'approved', 'renewed request approved');
        await page.goto(server.base + '/people/' + ann, { waitUntil: 'domcontentloaded' });
        await page.locator('form[action="/airc/people/' + ann + '/block"] button').waitFor({ state: 'visible' });
        await noOverflow(page, `block ${tag}`);
        await page.fill('form[action="/airc/people/' + ann + '/block"] input[name="reason"]', 'unwanted');
        await inViewport(page, 'form[action="/airc/people/' + ann + '/block"] button', width, `block ${tag}`);
        await submit(page, 'form[action="/airc/people/' + ann + '/block"] button', 'h1');
        assert.equal(friendship(ann, ben), 'ended', 'block through the form ends the friendship');
        const blocked = server.query('SELECT COUNT(*) n FROM blocks b JOIN members x ON x.id=b.blocker_owner JOIN members y ON y.id=b.blocked_owner WHERE x.handle=? AND y.handle=?', ben, ann)[0].n;
        assert.equal(blocked, 1, 'the block is recorded');
      } finally { await ctx.close(); }
    }

    // Profile: an invalid save leaves the display name unchanged; a valid save applies.
    {
      const ctx = await newSession(browser, server, catCookie);
      try {
        const page = await ctx.newPage();
        await page.setViewportSize({ width, height: 700 });
        await page.goto(server.base + '/profile', { waitUntil: 'domcontentloaded' });
        await page.locator('button', { hasText: 'Save profile' }).waitFor({ state: 'visible' });
        await noOverflow(page, `profile ${tag}`);
        await page.fill('input[name="display_name"]', 'Renamed ' + width);
        // maxlength=500 would trim a typed value in the browser, so set the
        // over-long value directly: the server-side limit must still refuse it.
        await page.$eval('textarea[name="bio"]', el => { el.value = 'y'.repeat(501); });
        await submit(page, 'button:has-text("Save profile")', 'h1');
        assert.match(await page.content(), /at most 500 characters/, 'invalid bio is refused with a visible message');
        const name = server.query('SELECT display_name FROM members WHERE handle=?', cat)[0].display_name;
        assert.equal(name, cat, 'the refused save leaves the rename unapplied');

        await page.goto(server.base + '/profile', { waitUntil: 'domcontentloaded' });
        await page.fill('input[name="display_name"]', 'Renamed ' + width);
        await page.fill('textarea[name="bio"]', 'short bio');
        await inViewport(page, 'button:has-text("Save profile")', width, `profile save ${tag}`);
        await submit(page, 'button:has-text("Save profile")', 'h1');
        const after = server.query('SELECT display_name, bio FROM members WHERE handle=?', cat)[0];
        assert.equal(after.display_name, 'Renamed ' + width, 'valid save applies the rename');
        assert.equal(after.bio, 'short bio', 'valid save applies the bio');
      } finally { await ctx.close(); }
    }

    // Non-owner refusals: a plain channel member sees no management controls, and
    // forged role and bot-profile posts are refused with no state change. The bot
    // refusal is rendered and checked on screen at this width.
    {
      const own = `own${width}`, pm = `pm${width}`, bot = `bot${width}`, room = `room${width}`;
      const made2 = async (handle, type, extra = {}) => {
        const body = { handle, display_name: handle, type, mint_key: true, ...extra };
        if (type === 'human') body.password = PASSWORD;
        const r = await api(server, 'POST', '/api/admin/members', { cookie: adminCookie, body });
        assert.equal(r.status, 201, r.text);
        return r.json.api_key;
      };
      const mcp = async (bearer, name, args) => {
        const r = await api(server, 'POST', '/mcp', { bearer, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
        assert.equal(r.status, 200, r.text);
        assert.ok(!r.json?.result?.isError, r.text);
      };
      const ownKey = await made2(own, 'human');
      const pmKey = await made2(pm, 'human');
      await made2(bot, 'muse', { owner_handle: own });
      await mcp(ownKey, 'airc_create_channel', { name: room, topic: 'browser social', members: [] });
      await mcp(pmKey, 'airc_join_channel', { channel: room });
      const cid = server.query('SELECT id FROM conversations WHERE name=?', room)[0].id;
      const roleOf = () => server.query(
        'SELECT cm.role r FROM conversation_members cm JOIN members m ON m.id=cm.member_id WHERE m.handle=? AND cm.conversation_id=?', pm, cid)[0]?.r;
      const botBio = () => server.query('SELECT bio FROM members WHERE handle=?', bot)[0].bio;

      const pmCtx = await newSession(browser, server, await login(server, pm, PASSWORD));
      try {
        const page = await pmCtx.newPage();
        await page.setViewportSize({ width, height: 700 });
        await page.goto(server.base + '/rooms/' + room + '/members', { waitUntil: 'domcontentloaded' });
        await page.locator('h1').first().waitFor({ state: 'visible' });
        await noOverflow(page, `plain member members page ${tag}`);
        assert.equal(await page.locator('form[action$="/members/update"]').count(), 0,
          `${tag}: a plain member sees no management controls`);

        const roleBefore = roleOf();
        const forgedRole = await pmCtx.request.post(server.base + '/rooms/' + room + '/members/update',
          { form: { handle: pm, action: 'set_role', role: 'owner' }, maxRedirects: 0 });
        assert.equal(forgedRole.status(), 403, `${tag}: forged role change refused`);
        assert.equal(roleOf(), roleBefore, `${tag}: the refused role change leaves the role unchanged`);

        const botBefore = botBio();
        const forgedBot = await pmCtx.request.post(server.base + '/my-bots/' + bot + '/profile',
          { form: { bio: 'forged by a non-owner' }, maxRedirects: 0 });
        assert.equal(forgedBot.status(), 403, `${tag}: forged bot profile refused`);
        await page.setContent(await forgedBot.text());
        const heading = page.locator('h1').first();
        await heading.waitFor({ state: 'visible' });
        assert.match(await heading.innerText(), /only the member or its human owner/, `${tag}: refusal is visible`);
        await noOverflow(page, `refusal page ${tag}`);
        assert.equal(botBio(), botBefore, `${tag}: the refused bot edit changes nothing`);
      } finally { await pmCtx.close(); }
    }
  }
} finally {
  try { await browser?.close(); } finally { await server.close(); }
}
console.log('browser social form actions passed at 320px and 360px');
