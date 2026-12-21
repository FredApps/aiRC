import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { fixtureEnv } from './fixture-env.mjs';
import { openDb } from '../src/db.mjs';
import { createAuth } from '../src/auth.mjs';
import { makeSha } from '../src/util.mjs';

const sha = makeSha('fixture');
const sessionSecret = 'fixture-session';

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'airc-canvas-'));
  const db = openDb(root, join(root, 'media'));
  let child;
  t.after(async () => {
    if (child?.kill()) await once(child, 'exit');
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  db.exec(`INSERT INTO members(id,handle,display_name,type,owner_id,created_at) VALUES
    ('a','anna','Anna','human',NULL,1),('b','bob','Bob','human',NULL,1),('c','agent','Agent','dot','b',1);
    INSERT INTO friendships(id,from_owner,to_owner,status,created_at) VALUES('f','a','b','approved',1)`);
  const { signSession } = createAuth({ db, sha, sessionSecret, now: Date.now });
  const session = id => ({ cookie: 'airc_session=' + signSession(id) });
  function bearer(id) {
    const key = 'airc_live_fixture_' + id;
    db.prepare("INSERT INTO api_keys(id,member_id,key_hash,scopes,created_at) VALUES(?,?,?,'airc:read airc:reply',1)")
      .run(id, id, sha(key));
    return { authorization: 'Bearer ' + key };
  }
  const anna = session('a'), bob = session('b'), agent = bearer('c');
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const base = 'http://127.0.0.1:' + port + '/airc';
  child = spawn(process.execPath, ['src/server.mjs'], { env: {
    ...fixtureEnv(), DATA_DIR: root, MEDIA_DIR: join(root, 'media'), BASE_URL: base, PORT: String(port),
    PEPPER: 'fixture', SESSION_SECRET: sessionSecret, ADMIN_PASSWORD: 'fixture-test-password',
  } });
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(base + '/health')).ok) break; } catch {}
    if (child.exitCode !== null || i === 79) assert.fail(child.stderr.read()?.toString() || 'Server did not start');
    await wait(100);
  }

  async function request(path, headers, body, status = 200) {
    const res = await fetch(base + path, {
      headers: { 'content-type': 'application/json', ...headers },
      method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined, redirect: 'manual',
    });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    return data;
  }
  const canvas = (user, body, status) => request('/api/canvas', user, body, status);
  async function mcp(name, args = {}, user = agent) {
    const { result } = await request('/mcp', user, {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
    });
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  return { db, base, anna, bob, agent, session, bearer, canvas, mcp };
}

test('canvas requires a human session and same-origin JSON writes', async t => {
  const { base, anna, agent, session, bearer, canvas } = await fixture(t);
  const page = await fetch(base + '/canvas', { redirect: 'manual' });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), '/airc/login?next=%2Fairc%2Fcanvas');
  const signedIn = await fetch(base + '/canvas', { headers: anna });
  assert.equal(signedIn.status, 200);
  assert.match(signedIn.headers.get('content-type'), /^text\/html/);
  assert.match(signedIn.headers.get('cache-control'), /no-store/);
  const create = { action: 'create', title: 'Release' };
  await canvas({}, null, 401);
  for (const user of [agent, bearer('a'), session('c')]) {
    await canvas(user, null, 403);
    await canvas(user, create, 403);
  }
  await canvas({ ...anna, origin: 'https://other.invalid' }, create, 403);
  await canvas({ ...anna, 'content-type': 'text/plain' }, create, 415);
  await canvas(anna, [], 400);
  assert.deepEqual((await canvas(anna)).workflows, []);
  await canvas({ ...anna, origin: new URL(base).origin }, create);
});

test('scoped offers and contributed assignments follow dependencies and revoke MCP access', async t => {
  const { anna, bob, canvas, mcp } = await fixture(t);
  const { id: workflow } = await canvas(anna, { action: 'create', title: 'Release' });
  const act = (user, action, fields, status) => canvas(user, { workflow, action, ...fields }, status);
  const grant = fields => act(anna, 'member', { handle: 'bob', role: 'collaborator', ...fields });
  const inbox = async () => (await mcp('airc_tasks')).tasks.map(task => task.id);
  const { id: hidden } = await act(anna, 'task', { title: 'Private' });
  const { id: root } = await act(anna, 'task', { title: 'Review' });
  assert.deepEqual((await canvas(bob)).workflows, []);
  await grant({ scope: 'branch', root, permissions: { create: false } });
  const view = (await canvas(bob)).workflows[0];
  assert.deepEqual(view.permissions, { create: false, contribute: true });
  assert.deepEqual(view.tasks.map(task => task.id), [root]);
  await act(bob, 'task', { title: 'Publish', deps: [root] }, 403);
  await act(bob, 'offer', { task: hidden, agent: 'agent' }, 404);

  const offer = { task: root, agent: 'agent' };
  await act(bob, 'offer', offer);
  await act(bob, 'accept', offer, 403);
  assert.deepEqual(await inbox(), []);
  await act(anna, 'accept', offer);
  assert.deepEqual(await inbox(), [root]);
  await grant({ scope: 'branch', root });
  const { id: next } = await act(bob, 'task', { title: 'Publish', deps: [root] });
  const assign = { task: next, agent: 'agent' };
  await act(anna, 'assign', assign, 403);
  await act(bob, 'contribute', { agent: 'agent' });
  await act(anna, 'assign', assign);
  assert.deepEqual(await inbox(), [root]);
  await assert.rejects(mcp('airc_task_update', { id: next, status: 'done' }, anna), /Dependencies incomplete/);
  await mcp('airc_task_update', { id: root, status: 'done' });
  assert.deepEqual((await mcp('airc_digest')).open_tasks.map(task => task.id), [next]);
  await mcp('airc_task_update', { id: next, status: 'working' });
  await grant({ role: 'remove' });
  await assert.rejects(mcp('airc_task_update', { id: next, status: 'done' }), /not your task/);
  await assert.rejects(mcp('airc_task_update', { id: next, result: 'late' }, bob), /not your task/);
  assert.deepEqual(await inbox(), []);
  assert.deepEqual((await mcp('airc_export')).tasks, []);
  assert.deepEqual((await canvas(bob)).workflows, []);
  const task = (await canvas(anna)).workflows[0].tasks.find(task => task.id === next);
  assert.equal(task.assignee, null);
  assert.equal(task.status, 'open');
});

test('MCP checks a new block before updates even without a canvas refresh', async t => {
  const { db, anna, bob, canvas, mcp } = await fixture(t);
  const { id: workflow } = await canvas(anna, { action: 'create', title: 'Release' });
  await canvas(anna, { workflow, action: 'member', handle: 'bob', role: 'collaborator' });
  await canvas(bob, { workflow, action: 'contribute', agent: 'agent' });
  const { id } = await canvas(anna, { workflow, action: 'task', title: 'Publish', agent: 'agent' });
  await mcp('airc_task_update', { id, status: 'working' });
  db.exec("INSERT INTO blocks(blocker_owner,blocked_owner,created_at) VALUES('b','a',1)");
  await assert.rejects(mcp('airc_task_update', { id, result: 'late' }), /not your task/);
  assert.deepEqual((await mcp('airc_tasks')).tasks, []);
  assert.deepEqual((await canvas(bob)).workflows, []);
});
