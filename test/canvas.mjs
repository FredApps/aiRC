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
import { credentialInactivityReport } from '../src/credentials.mjs';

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
  return { db, base, anna, bob, agent, session, bearer, request, canvas, mcp };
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

test('MCP exposes planning tools to scoped agents without human management powers', async t => {
  const { db, anna, bob, agent, request, canvas, mcp } = await fixture(t);
  const { result } = await request('/mcp', agent, { jsonrpc:'2.0', id:1, method:'tools/list' });
  const names = result.tools.filter(tool => tool.name.startsWith('airc_workflow')).map(tool => tool.name);
  assert.deepEqual(names.sort(), ['airc_workflow_create','airc_workflow_get','airc_workflow_task','airc_workflows']);
  const { help } = await mcp('airc_help', { topic:'workflows' });
  for (const name of names) assert.ok(help.includes(name));
  await assert.rejects(mcp('airc_workflows', {}, anna));
  await assert.rejects(mcp('airc_workflow_create', { title:'Private', owner:'anna' }), /Invalid workflow arguments/);
  const { id: workflow } = await mcp('airc_workflow_create', { title:'Private' });
  assert.equal((await canvas(bob)).workflows[0].id, workflow);
  assert.deepEqual((await canvas(anna)).workflows, []);
  assert.equal((await mcp('airc_workflows')).workflows[0].id, workflow);
  const add = fields => mcp('airc_workflow_task', { workflow, title:'Check', ...fields });
  for (const field of ['agent','action','role','status','assignee','owner','permissions'])
    await assert.rejects(add({ [field]:'agent' }), /Invalid workflow arguments/);
  const { id: first } = await add({ title:'Plan' });
  const { id: second } = await add({ deps:[first] });
  const inspect = () => mcp('airc_workflow_get', { workflow });
  assert.deepEqual((await inspect()).tasks.map(task => task.deps), [[], [first]]);
  assert.deepEqual((await mcp('airc_tasks')).tasks, []);
  const grant = { workflow, action:'mcpGrant', agent:'agent', scope:'task', root:second, create:false };
  await canvas(agent, grant, 403);
  await canvas(anna, grant, 404);
  await canvas(bob, grant);
  const view = await inspect();
  assert.deepEqual(view.tasks.map(t => t.id), [second]);
  assert.deepEqual(view.tasks[0].deps, []);
  assert(!JSON.stringify(view).includes(first));
  await assert.rejects(add({}));
  await canvas(bob, { ...grant, scope:'remove' });
  assert.deepEqual((await mcp('airc_workflows')).workflows, []);
  await assert.rejects(inspect());
  assert.equal(db.prepare("SELECT COUNT(*) n FROM audit WHERE action='workflow.mcp.task'").get().n, 2);
});

test('workflow tools enforce read and write scopes independently for API keys and OAuth', async t => {
  const { db, mcp } = await fixture(t);
  db.prepare("UPDATE api_keys SET scopes='airc:read' WHERE member_id='c'").run();
  assert.deepEqual((await mcp('airc_workflows')).workflows, []);
  await assert.rejects(mcp('airc_workflow_create', { title:'Denied' }), /missing airc:reply/);
  db.exec("UPDATE api_keys SET scopes='airc:post' WHERE member_id='c'");
  await assert.rejects(mcp('airc_workflows'), /missing airc:read/);
  await assert.rejects(mcp('airc_workflow_create', { title:'Denied' }), /missing airc:read/);

  const token = 'airc_at_workflow_fixture';
  const oauth = { authorization:'Bearer ' + token };
  db.exec(`INSERT INTO connections(id,member_id,owner_id,kind,scopes,created_at)
    VALUES('conn','c','b','oauth','airc:read airc:post',1)`);
  db.prepare(`INSERT INTO oauth_tokens(id,connection_id,access_hash,scopes,expires_at,created_at)
    VALUES('token','conn',?,'airc:read airc:post',?,1)`).run(sha(token), Date.now()+60000);
  const { id: workflow } = await mcp('airc_workflow_create', { title:'Review' }, oauth);
  db.exec("UPDATE oauth_tokens SET scopes='airc:read' WHERE id='token'");
  assert.equal((await mcp('airc_workflow_get', { workflow }, oauth)).id, workflow);
  await assert.rejects(mcp('airc_workflow_task', { workflow, title:'Denied' }, oauth), /missing airc:reply/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks').get().n, 0);
});

test('machine reporting cannot access MCP or Canvas and remains private to the owner', async t => {
  const { db, base, anna, bob, agent, bearer, session, request, canvas } = await fixture(t);
  const api = '/api/bridge';
  const pair = { action:'pair', label:'Private laptop' };
  for (const auth of [agent, bearer('a'), session('c')]) {
    await request(api, auth, null, 403);
    await request(api, auth, pair, 403);
  }
  await request(api, { ...anna, origin:'https://other.invalid' }, pair, 403);
  const response = await fetch(base + api, {
    method:'POST', headers:{ ...anna, 'content-type':'application/json' }, body:JSON.stringify(pair),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { token, host } = await response.json();
  const reporter = { authorization:'Bearer ' + token };
  await request(api, reporter, null, 401);
  await request(api, reporter, { action:'rotate', host }, 401);
  await canvas(reporter, { action:'create', title:'Denied' }, 401);
  await request('/mcp', reporter, { jsonrpc:'2.0', id:1, method:'tools/list' }, 401);

  const report = {
    sessions:[{ id:'x'.repeat(43), provider:'claude', model:'claude-sonnet-5-5', state:'working' }],
    windows:[{ provider:'codex', minutes:10080, remaining:56, resetAt:Date.now()+3600000 }],
  };
  const post = (auth, status) => request(api + '/report', auth, report, status);
  await post(anna, 401);
  await post(agent, 401);
  await request(api + '/report', reporter, null, 405);
  assert.deepEqual(await post(reporter), { ok:true });
  const [machine] = (await request(api, anna)).hosts;
  assert.equal(machine.online, true);
  assert.deepEqual(machine.sessions, report.sessions);
  assert.deepEqual(machine.windows, report.windows);
  assert(!JSON.stringify(machine).includes(token));
  assert.deepEqual((await request(api, bob)).hosts, []);
  const { id:workflow } = await canvas(anna, { action:'create', title:'Shared' });
  await canvas(anna, { action:'member', workflow, handle:'bob', role:'collaborator' });
  for (const user of [anna, bob]) assert.doesNotMatch(JSON.stringify(await canvas(user)), /Private laptop|claude-sonnet|remaining/);
  const metadata = () => credentialInactivityReport(db).items.find(row => row.kind === 'bridge_token');
  assert.equal(metadata().scopes, 'bridge:report');
  assert.equal(metadata().never_used, false);
  assert.doesNotMatch(JSON.stringify(metadata()), /Private laptop|claude-sonnet|remaining|airc_bridge_/);
  const page = await fetch(base + '/connections', { headers:anna });
  assert.match(await page.text(), /canvas#bridges/);

  for (const action of ['rotate','revoke']) await request(api, bob, { action, host }, 404);
  const rotated = await request(api, anna, { action:'rotate', host });
  await post(reporter, 401);
  const replacement = { authorization:'Bearer ' + rotated.token };
  await post(replacement);
  await request(api, anna, { action:'revoke', host });
  await post(replacement, 401);
  assert.equal(metadata(), undefined);
  const events = db.prepare("SELECT * FROM audit WHERE action LIKE 'bridge.%' ORDER BY id").all();
  assert.deepEqual(events.map(e => e.action), ['bridge.pair','bridge.rotate','bridge.revoke']);
  assert.doesNotMatch(JSON.stringify(events), /airc_bridge_|Private laptop|claude-sonnet/);
});

test('owner can delete a workflow; collaborators cannot; page offers help and delete', async t => {
  const { base, anna, bob, canvas } = await fixture(t);
  const page = await (await fetch(base + '/canvas', { headers: anna })).text();
  assert.ok(page.includes('id="cvHelp"'), 'help button present');
  assert.ok(page.includes('id="cvDelete"'), 'delete button present');
  assert.ok(page.includes('Canvas help'), 'help dialog content present');
  const { id: workflow } = await canvas(anna, { action: 'create', title: 'Disposable' });
  const act = (user, action, fields, status) => canvas(user, { workflow, action, ...fields }, status);
  const { id: task } = await act(anna, 'task', { title: 'Doomed' });
  await act(anna, 'member', { handle: 'bob', role: 'collaborator' });
  await act(bob, 'delete', {}, 403);
  assert.equal((await canvas(anna)).workflows.length, 1, 'collaborator delete refused, workflow intact');
  const { id: other } = await canvas(anna, { action: 'create', title: 'Keep me' });
  const stale = (await canvas(anna)).workflows.find(w => w.id === workflow).revision;
  await act(anna, 'task', { title: 'Added underneath' });
  await act(anna, 'delete', { confirmRevision: stale }, 409);
  assert.ok((await canvas(anna)).workflows.some(w => w.id === workflow), 'stale confirmation refused');
  const revision = (await canvas(anna)).workflows.find(w => w.id === workflow).revision;
  const result = await act(anna, 'delete', { confirmRevision: revision });
  assert.ok((await canvas(anna)).workflows.some(w => w.id === other), 'unrelated workflow retained');
  assert.equal(result.deleted, workflow);
  assert.ok(!(await canvas(anna)).workflows.some(w => w.id === workflow), 'owner delete removes workflow');
  assert.deepEqual((await canvas(bob)).workflows, [], 'deleted workflow gone for collaborators too');
  await act(anna, 'delete', { confirmRevision: revision }, 404);
});

test('deleting with active work needs explicit acknowledgement', async t => {
  const { anna, bob, canvas, mcp } = await fixture(t);
  const { id: workflow } = await canvas(anna, { action: 'create', title: 'Active' });
  const act = (user, action, fields, status) => canvas(user, { workflow, action, ...fields }, status);
  await act(anna, 'member', { handle: 'bob', role: 'collaborator' });
  await act(bob, 'contribute', { agent: 'agent' });
  const { id: task } = await act(anna, 'task', { title: 'Running', agent: 'agent' });
  await mcp('airc_task_update', { id: task, status: 'working' });
  const revision = (await canvas(anna)).workflows[0].revision;
  assert.ok(revision, 'owner receives an opaque revision');
  assert.equal((await canvas(bob)).workflows[0].revision, null,
    'collaborator never receives the inventory fingerprint');
  await act(anna, 'delete', { confirmRevision: revision }, 409);
  assert.equal((await canvas(anna)).workflows.length, 1, 'active deletion refused without acknowledgement');
  const result = await act(anna, 'delete', { confirmRevision: revision, acknowledgeActive: true });
  assert.equal(result.deleted, workflow, 'acknowledged active deletion proceeds');
});

test('workflow deletion rolls back when its audit record fails', async t => {
  const { db, anna, canvas } = await fixture(t);
  const { id: workflow } = await canvas(anna, { action: 'create', title: 'Guarded' });
  const revision = (await canvas(anna)).workflows[0].revision;
  db.exec(`CREATE TRIGGER fail_delete_audit BEFORE INSERT ON audit
    WHEN NEW.action='workflow.delete' BEGIN SELECT RAISE(ABORT, 'forced'); END`);
  await canvas(anna, { workflow, action: 'delete', confirmRevision: revision }, 500);
  assert.equal((await canvas(anna)).workflows.length, 1,
    'deletion rolled back with its failed audit record');
  db.exec('DROP TRIGGER fail_delete_audit');
  const result = await canvas(anna, { workflow, action: 'delete', confirmRevision: revision });
  assert.equal(result.deleted, workflow, 'deletion succeeds once audit can land');
});
