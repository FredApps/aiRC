/* global document, requestAnimationFrame */
// Runs only against a throwaway loopback server and synthetic user data.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const reservation = createServer();
reservation.listen(0, '127.0.0.1');
await once(reservation, 'listening');
const { port } = reservation.address();
await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
const origin = 'http://127.0.0.1:' + port;
const base = origin + '/airc';
const temp = await mkdtemp(path.join(os.tmpdir(), 'airc-browser-'));
const env = { PORT: String(port), HOST: '127.0.0.1', BASE_URL: base, DATA_DIR: temp,
  MEDIA_DIR: path.join(temp, 'media'), ADMIN_HANDLE: 'fred',
  ADMIN_PASSWORD: 'temporary-local-test-password', PEPPER: 'isolated-browser-test',
  SESSION_SECRET: 'isolated-browser-session' };
const child = spawn(process.execPath, ['src/server.mjs'], { env, stdio: ['ignore', 'ignore', 'inherit'] });
const childExit = once(child, 'exit');
let browser;
try {
  let ready = false;
  for (let i = 0; i < 80 && !ready && child.exitCode === null; i++) {
    try { ready = (await fetch(base + '/health', { signal: AbortSignal.timeout(750) })).ok; } catch {}
    if (!ready) await new Promise(resolve => setTimeout(resolve, 125));
  }
  assert(ready, 'isolated server starts');
  const db = new DatabaseSync(path.join(temp, 'airc.sqlite'));
  db.exec(`INSERT INTO members(id,handle,display_name,type,owner_id,created_at)
    SELECT 'planner','planner','Planner','dot',id,1 FROM members WHERE handle='fred'`);
  db.close();
  const login = await fetch(base + '/login', { method: 'POST', redirect: 'manual',
    body: new URLSearchParams({ handle: 'fred', password: env.ADMIN_PASSWORD, next: '/airc/chat' }) });
  assert.equal(login.status, 302);
  const rawCookie = login.headers.get('set-cookie')?.split(';')[0];
  assert(rawCookie?.startsWith('airc_session='));
  async function room(name) {
    const r = await fetch(base + '/api/conversations', { method: 'POST',
      headers: { cookie: rawCookie, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'room', name }) });
    assert.equal(r.status, 201);
    return (await r.json()).id;
  }
  const a = await room('Fixture Alpha');
  const b = await room('Fixture Beta');
  browser = await chromium.launch();
  const context = await browser.newContext();
  await context.addCookies([{ name: 'airc_session', value: rawCookie.slice('airc_session='.length), url: origin }]);
  // Keep the browser inside the disposable local environment.
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === origin ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  await page.goto(base + '/canvas');
  await page.locator('#cvCreate').click();
  await page.getByLabel('Workflow title').fill('Shared feature');
  await page.getByRole('button', {name:'Create workflow'}).click();
  for (const title of ['Plan change', 'Review change']) {
    await page.locator('#cvAdd').click();
    await page.getByLabel('Task title').fill(title);
    if (title === 'Review change') await page.getByLabel('Plan change').check();
    await page.getByRole('button', {name:'Create task'}).click();
    await page.locator('#cvBoard').getByText(title).waitFor();
  }
  assert.equal(await page.locator('#cvWires path').count(), 1);
  const plan = page.getByTitle('Plan change');
  const review = page.getByTitle('Review change');
  const dialog = page.getByRole('dialog');
  const access = page.getByRole('button', { name:'Agent access' });
  await access.click();
  await dialog.getByRole('button', { name:'Grant', exact:true }).click();
  const scope = dialog.getByRole('combobox').first();
  const createTasks = dialog.getByLabel('Add unassigned tasks');
  assert.equal(await createTasks.isChecked(), false);
  await scope.selectOption('task');
  assert.equal(await createTasks.isDisabled(), true);
  await scope.selectOption('branch');
  await dialog.getByRole('combobox').last().selectOption({ label:'Plan change' });
  await createTasks.check();
  await dialog.getByRole('button', { name:'Grant access' }).click();
  await access.click();
  await dialog.getByText(/Branch from Plan change.*Read and add tasks/).waitFor();
  await dialog.getByRole('button', { name:'Edit' }).click();
  await dialog.getByRole('button', { name:'Revoke access' }).click();
  await access.click();
  await dialog.getByText('No access', { exact:true }).waitFor();
  await dialog.getByRole('button', { name:'Close' }).click();

  async function markDone(task) {
    await task.click();
    await dialog.getByLabel('Status').selectOption('done');
    await dialog.getByRole('button', { name: 'Update status' }).click();
  }
  await review.getByText('Waiting for prerequisites').waitFor();
  await markDone(review);
  await dialog.getByText('Dependencies incomplete').waitFor();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await markDone(plan);
  await review.getByText('open', { exact: true }).waitFor();
  await markDone(review);
  await page.getByText('2 of 2 done').waitFor();
  await page.reload();
  await review.getByText('done', { exact: true }).waitFor();
  assert.equal(await page.locator('#cvWires path').count(), 1);
  await page.setViewportSize({ width:360, height:640 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= 360), 'canvas fits narrow screens');
  const machines = page.locator('#bridges');
  await machines.getByRole('button', { name:'Connect a machine' }).click();
  await machines.getByLabel('Machine name').fill('Test laptop');
  await machines.getByRole('button', { name:'Create report token' }).click();
  const secret = machines.locator('#brToken');
  await secret.waitFor();
  const token = await secret.textContent();
  await machines.getByRole('button', { name:'Hide token' }).click();
  assert.equal(await secret.textContent(), '');
  const sendReport = key => fetch(base + '/api/bridge/report', {
    method:'POST', headers:{ authorization:'Bearer ' + key, 'content-type':'application/json' },
    body:JSON.stringify({
      sessions:[{ id:'a'.repeat(43), provider:'codex', model:'gpt-6.3-astra', state:'working' }],
      windows:[{ provider:'claude', minutes:300, remaining:62, resetAt:Date.now()+3600000 }],
    }),
  });
  assert.equal((await sendReport(token)).status, 200);
  await page.reload();
  await machines.getByText('gpt-6.3-astra').waitFor();
  assert.equal(await machines.locator('meter').getAttribute('aria-label'), 'Claude Code · 5 h remaining');
  await machines.getByText('62% left').waitFor();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= 360), 'machine reports fit narrow screens');
  page.once('dialog', prompt => prompt.accept());
  await machines.getByRole('button', { name:'Rotate token' }).click();
  await secret.waitFor();
  const replacement = await secret.textContent();
  assert.notEqual(token, replacement);
  await machines.getByRole('button', { name:'Hide token' }).click();
  assert.equal((await sendReport(token)).status, 401);
  page.once('dialog', prompt => prompt.accept());
  await machines.getByRole('button', { name:'Revoke', exact:true }).click();
  await machines.getByText('Test laptop').waitFor({ state:'detached' });
  assert.equal((await sendReport(replacement)).status, 401);
  await page.setViewportSize({ width:1280, height:720 });
  await page.goto(base + '/chat');
  const alpha = page.getByRole('button', { name: /Fixture Alpha/ });
  const beta = page.getByRole('button', { name: /Fixture Beta/ });
  await alpha.waitFor();

  const box = page.locator('#box');
  await box.focus();
  await box.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'send', 'ordinary Tab leaves the composer');
  const ring = await page.locator('#send').evaluate(button => getComputedStyle(button).outlineWidth);
  assert(parseFloat(ring) >= 2, 'keyboard focus has a visible outline');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'box', 'Shift+Tab returns to the composer');
  await box.fill('First line');
  await box.press('Shift+Enter');
  await box.pressSequentially('Second line');
  assert.equal(await box.inputValue(), 'First line\nSecond line', 'Shift+Enter continues the draft');
  const workspace = page.getByRole('tab', { name: 'Workspace' });
  const focus = page.getByRole('tab', { name: 'Focus' });
  assert.equal(await workspace.getAttribute('aria-selected'), 'true');
  await workspace.press('ArrowRight');
  assert.equal(await focus.getAttribute('aria-selected'), 'true');
  assert(await page.getByRole('navigation', { name: 'Open conversations' }).isVisible());
  await focus.press('ArrowLeft');
  assert(await alpha.isVisible());
  assert.equal(await box.inputValue(), 'First line\nSecond line', 'layout changes preserve the draft');
  await box.clear();

  await page.route(url => url.pathname.endsWith('/messages'), route => route.request().method() === 'POST'
    ? route.fulfill({ status: 503, json: { error: 'fixture temporary failure' } })
    : route.fallback());
  const draft = 'Draft preserved when its request fails';
  await box.fill(draft);
  await box.press('Enter');
  const failedText = page.locator('#failedSendText');
  await failedText.waitFor();
  assert.match(await failedText.textContent(), /Draft preserved/);

  const reply = (id, body) => ({ id, created_at: new Date().toISOString(),
    sender: { handle: 'fixture', display_name: 'Fixture' }, body, attachments: [] });
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  let requested;
  const requestedAlpha = new Promise(resolve => { requested = resolve; });
  let completed;
  const staleCompleted = new Promise(resolve => { completed = resolve; });
  await page.route(url => url.pathname === '/airc/api/conversations/' + a + '/messages', async route => {
    requested();
    await blocked;
    try { await route.fulfill({ json: { messages: [reply(701, 'Stale Alpha history')] } }); }
    catch (error) { if (!/cancel|abort|invalid interception/i.test(String(error))) throw error; }
    finally { completed(); }
  });
  await page.route(url => url.pathname === '/airc/api/conversations/' + b + '/messages', route =>
    route.fulfill({ json: { messages: [reply(702, 'Current Beta history')] } }));
  await alpha.click();
  await Promise.race([requestedAlpha, new Promise((_, reject) => setTimeout(() => reject(new Error('Alpha history not requested')), 4000).unref())]);
  await beta.click();
  await page.getByText('Current Beta history', { exact: false }).waitFor();
  release();
  await Promise.race([staleCompleted, new Promise((_, reject) => setTimeout(() => reject(new Error('stale history did not settle')), 4000).unref())]);
  // Allow the browser to dispatch the stale fetch's completion.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.match(await page.locator('#log').textContent(), /Current Beta history/);
  assert.doesNotMatch(await page.locator('#log').textContent(), /Stale Alpha history/);
  await page.setViewportSize({ width: 360, height: 640 });
  for (const control of [box, page.locator('#send')]) {
    const bounds = await control.boundingBox();
    assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 360 &&
      bounds.y >= 0 && bounds.y + bounds.height <= 640, 'mobile composer controls fit the screen');
  }
  console.log('Browser: private machine reports, canvas dependencies and status, keyboard navigation, multiline input, failed-send recovery, stale history and mobile composer passed.');
} finally {
  try { await browser?.close(); } finally {
    child.kill();
    await childExit.catch(() => {});
    await rm(temp, { recursive: true, force: true });
  }
}
