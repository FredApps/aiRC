// Shared fixture for the Playwright browser checks (browser-nav.mjs, browser-flows.mjs).
// Runs only against a throwaway loopback server with synthetic users and data.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';

export const ADMIN_HANDLE = 'fred';
export const ADMIN_PASSWORD = 'temporary-local-test-password';

// Starts an isolated aiRC server in a temporary data directory on a free loopback port.
export async function startServer() {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  const origin = 'http://127.0.0.1:' + port;
  const base = origin + '/airc';
  const temp = await mkdtemp(path.join(os.tmpdir(), 'airc-browser-flow-'));
  const dbPath = path.join(temp, 'airc.sqlite');
  const env = { PORT: String(port), HOST: '127.0.0.1', BASE_URL: base, DATA_DIR: temp,
    MEDIA_DIR: path.join(temp, 'media'), ADMIN_HANDLE, ADMIN_PASSWORD, PEPPER: 'isolated-browser-test',
    SESSION_SECRET: 'isolated-browser-session', PERMISSION_MODE: 'enforce' };
  const child = spawn(process.execPath, ['src/server.mjs'], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  const exited = once(child, 'exit');
  let ready = false;
  for (let i = 0; i < 80 && !ready && child.exitCode === null; i++) {
    try { ready = (await fetch(base + '/health', { signal: AbortSignal.timeout(750) })).ok; } catch {}
    if (!ready) await new Promise(resolve => setTimeout(resolve, 125));
  }
  assert(ready, 'isolated server starts');
  return {
    origin, base,
    // Read-only SQL against the isolated database; each call opens and closes its own handle.
    query(sql, ...args) {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try { return db.prepare(sql).all(...args); } finally { db.close(); }
    },
    // Test-only fixture adjustments (for example expiring a case window). Never used for assertions of behaviour.
    run(sql, ...args) {
      const db = new DatabaseSync(dbPath);
      try { db.prepare(sql).run(...args); } finally { db.close(); }
    },
    async close() {
      child.kill();
      await exited.catch(() => {});
      await rm(temp, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

// One HTTP call to the isolated server. Redirects are not followed so denials stay visible.
export async function api(server, method, route, { cookie, bearer, body, form } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (bearer) headers.authorization = 'Bearer ' + bearer;
  let payload;
  if (form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    payload = new URLSearchParams(form).toString();
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(server.base + route, { method, redirect: 'manual', headers, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json, location: res.headers.get('location'),
    cookie: res.headers.get('set-cookie')?.split(';')[0] };
}

export async function login(server, handle, password) {
  const res = await api(server, 'POST', '/login', { form: { handle, password } });
  assert.equal(res.status, 302, handle + ' signs in');
  assert(res.cookie?.startsWith('airc_session='), handle + ' receives a session cookie');
  return res.cookie;
}

// A browser context carrying one session. Every request to another origin is refused.
export async function newSession(browser, server, cookie) {
  const context = await browser.newContext();
  await context.addCookies([{ name: 'airc_session', value: cookie.slice('airc_session='.length), url: server.origin }]);
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === server.origin ? route.continue() : route.abort();
  });
  return context;
}
