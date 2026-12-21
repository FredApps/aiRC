import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, checkDbIntegrity } from '../src/db.mjs';
import { createAccess } from '../src/access.mjs';
import { listMemberTasks } from '../src/tasks.mjs';
import { createWorkflows } from '../src/workflows.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-workflows-'));
  let db = openDb(dir, dir);
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true }); });
  for (const [name, owner] of [['alice'], ['bob'], ['eve'], ['a','alice'], ['b','bob'], ['c','bob'], ['e','eve']]) {
    db.prepare('INSERT INTO members(id,handle,display_name,type,owner_id,created_at) VALUES(?,?,?,?,?,1)')
      .run(name, name, name, owner ? 'agent' : 'human', owner ?? null);
  }
  db.exec("INSERT INTO friendships(id,from_owner,to_owner,status,created_at) VALUES('ab','alice','bob','approved',1)");
  const memberById = mid => db.prepare('SELECT * FROM members WHERE id=?').get(mid);
  const options = () => ({ db, memberById, ...createAccess({ db, memberById }) });
  let api = createWorkflows(options());
  const { id } = api.act(memberById('alice'), { action: 'create', title: ' Project ' });
  const act = (name, action, fields) => api.act(memberById(name), { workflow: id, action, ...fields });
  const agent = (name, action, args = {}) => api.agentAct(memberById(name), action, args);
  const allow = (agent, options) => act('alice', 'mcpGrant', { agent, scope: 'workflow', root: null, create: true, ...options });
  const snapshot = (name = 'alice') => api.snapshot(memberById(name));
  const board = name => snapshot(name).workflows.find(w => w.id === id);
  const member = (role, options) => act('alice', 'member', { handle: 'bob', role, ...options });
  const task = (title, agent, deps) => act('alice', 'task', { title, agent, deps }).id;
  const inbox = name => listMemberTasks(db, name).map(row => row.id);
  function update(tid, status) {
    api.checkStatus(api.reconcileTask(tid), status);
    db.prepare('UPDATE tasks SET status=? WHERE id=?').run(status, tid);
    api.reconcileTask(tid);
  }
  function reopen() {
    db.close();
    db = openDb(dir, dir);
    assert.equal(checkDbIntegrity(db).ok, true);
    api = createWorkflows(options());
  }
  return { id, act, agent, allow, snapshot, board, member, task, inbox, update, reopen,
    exec: query => db.exec(query), read: mid => api.reconcileMember(mid) };
}

test('only active human members can access workflows, owner controls assignments and roles', t => {
  const { act, snapshot, board, member, task, inbox, exec } = fixture(t);
  assert.equal(board().title, 'Project');
  assert.deepEqual(snapshot('bob').workflows, []);
  assert.deepEqual(snapshot('bob').agents, [{ handle: 'b', type: 'agent' }, { handle: 'c', type: 'agent' }]);
  assert.deepEqual(board().agents, [{ handle: 'a', type: 'agent', owner: 'alice' }]);
  assert.throws(() => snapshot('a'), { status: 403 });
  assert.throws(() => act('eve', 'task', { title: 'Hidden' }), { status: 404 });
  for (const handle of ['eve','alice','a','missing'])
    assert.throws(() => act('alice', 'member', { handle, role: 'viewer' }), { status: 403 });
  member('viewer');
  assert.equal(board('bob').role, 'viewer');
  for (const action of ['task','contribute','offer','status','member','assign','accept','decline'])
    assert.throws(() => act('bob', action), { status: 403 });
  member('collaborator');
  const { id } = act('bob', 'task', { title: 'Review' });
  assert.deepEqual(inbox('bob'), []);
  assert.deepEqual(inbox('a'), []);
  assert.throws(() => act('bob', 'task', { title: 'Forced', agent: 'a' }), { status: 403 });
  for (const action of ['status','member','assign','accept','decline'])
    assert.throws(() => act('bob', action, { task: id, agent: 'a' }), { status: 403 });
  assert.throws(() => act('bob', 'contribute', { agent: 'a' }), { status: 403 });
  act('alice', 'assign', { task: id, agent: 'a' });
  assert.deepEqual(inbox('a'), [id]);
  exec("UPDATE members SET status='disabled' WHERE id='b'");
  assert.throws(() => act('bob', 'contribute', { agent: 'b' }), { status: 403 });
  assert.deepEqual(snapshot('bob').agents, [{ handle: 'c', type: 'agent' }]);
  assert.throws(() => task('Bad', 'b'), { status: 403 });
});

test('task ids and dependencies stay within one workflow, malformed writes are atomic', t => {
  const { act, task, board } = fixture(t);
  const workflow = act('alice', 'create', { title: 'Other' }).id;
  const foreign = act('alice', 'task', { workflow, title: 'Other task' }).id;
  const tid = task('First');
  for (const deps of [null, {}, [foreign], ['no'], [tid, tid], [1]])
    assert.throws(() => task('Bad', 'a', deps), { status: 400 });
  for (const title of [null, [], ' ', 'x'.repeat(201)])
    assert.throws(() => task(title), { status: 400 });
  assert.throws(() => act('alice', 'assign', { task: foreign, agent: 'a' }), { status: 404 });
  assert.throws(() => act('alice', 'status', { task: tid, status: 'ready' }), { status: 400 });
  assert.throws(() => act('alice', 'status', { task: [], status: 'done' }), { status: 400 });
  assert.deepEqual(board().tasks, [{ id: tid, title: 'First', status: 'open', assignee: null, deps: [] }]);
});

test('MCP updates release ready work, reopening gates descendants and persists across restarts', t => {
  const { task, board, inbox, update, act, reopen } = fixture(t);
  const first = task('First', 'a'), second = task('Second', 'a', [first]), last = task('Last', 'a', [second]);
  assert.deepEqual(inbox('a'), [first]);
  assert.equal(board().tasks[1].assignee, 'a');
  assert.equal(board().tasks[1].waiting, 'dependencies');
  assert.throws(() => update(second, 'done'), { status: 409 });
  assert.throws(() => act('alice', 'status', { task: second, status: 'working' }), { status: 409 });
  update(first, 'cancelled');
  assert.ok(!inbox('a').includes(second));
  update(first, 'done');
  assert.ok(inbox('a').includes(second));
  update(second, 'done');
  update(last, 'working');
  assert.ok(inbox('a').includes(last));
  update(first, 'open');
  assert.ok(!inbox('a').includes(last));
  reopen();
  assert.equal(board().tasks[2].status, 'open');
  act('alice', 'status', { task: first, status: 'done' });
  assert.ok(inbox('a').includes(last));
});

test('offers grant only the accepted task, decline keeps original assignment, removal revokes', t => {
  const { act, member, task, board, inbox, reopen } = fixture(t);
  member('collaborator');
  const first = task('First', 'a'), other = task('Other');
  const offer = { task: first, agent: 'b' };
  act('bob', 'offer', offer);
  assert.deepEqual(board().offers, [{ ...offer, owner: 'bob' }]);
  assert.throws(() => act('alice', 'accept', { ...offer, task: other }), { status: 404 });
  act('alice', 'decline', offer);
  assert.deepEqual(inbox('a'), [first]);
  assert.deepEqual(inbox('b'), []);
  act('bob', 'offer', offer);
  act('alice', 'accept', offer);
  reopen();
  assert.deepEqual(inbox('b'), [first]);
  assert.deepEqual(board().offers, []);
  assert.throws(() => act('alice', 'assign', { task: other, agent: 'b' }), { status: 403 });
  act('bob', 'offer', { task: other, agent: 'c' });
  member('remove');
  assert.deepEqual(inbox('b'), []);
  assert.deepEqual(board().offers, []);
  assert.equal(board('bob'), undefined);
});

test('withdrawal revokes queued and running grants, retaining completed attribution only', t => {
  const { act, task, member, inbox, board, update } = fixture(t);
  member('collaborator');
  act('bob', 'contribute', { agent: 'b' });
  const done = task('Finished', 'b'), running = task('Running', 'b');
  task('Queued', 'b', [running]);
  update(done, 'done');
  update(running, 'working');
  act('bob', 'withdraw', { agent: 'b' });
  assert.deepEqual(inbox('b'), []);
  assert.deepEqual(board().tasks.map(t => t.assignee), ['b', null, null]);
  update(done, 'open');
  assert.equal(board().tasks[0].assignee, null);
  act('bob', 'contribute', { agent: 'b' });
  act('alice', 'assign', { task: running, agent: 'b' });
  member('viewer');
  assert.deepEqual(inbox('b'), []);
});

test('blocks and changes of ownership invalidate grants before scoped MCP reads', t => {
  const { act, task, member, board, inbox, exec, read } = fixture(t);
  member('collaborator');
  for (const agent of ['b','c']) {
    act('bob', 'contribute', { agent });
    task(agent, agent);
  }
  exec("UPDATE members SET owner_id='eve' WHERE id='b'");
  read('b');
  assert.deepEqual(inbox('b'), []);
  assert.equal(inbox('c').length, 1);
  exec("INSERT INTO blocks(blocker_owner,blocked_owner,created_at) VALUES('alice','bob',1)");
  read('c');
  assert.deepEqual(inbox('c'), []);
  assert.equal(board('bob'), undefined);
  assert.equal(board().agents.length, 1);
});

test('a collaborator may retract one offer or assignment without withdrawing other work', t => {
  const { act, member, task, board, inbox } = fixture(t);
  member('collaborator');
  const offer = { task: task('Review'), agent: 'b' };
  act('bob', 'offer', offer);
  act('bob', 'retract', offer);
  assert.deepEqual(board().offers, []);
  act('bob', 'offer', offer);
  act('alice', 'accept', offer);
  act('bob', 'contribute', { agent:'b' });
  const other = task('Second task', 'b');
  act('bob', 'retract', offer);
  assert.deepEqual(inbox('b'), [other]);
  assert.equal(board().tasks[0].assignee, null);
});

test('branches include downstream joins but hide unrelated tasks, prerequisites and participants', t => {
  const { act, task, member, board, exec, reopen } = fixture(t);
  const hidden = task('Hidden', 'a'), root = task('Start', null, [hidden]);
  const sibling = task('Sibling', null, [hidden]), join = task('Join', null, [root, sibling]);
  exec("INSERT INTO friendships(id,from_owner,to_owner,status,created_at) VALUES('ae','alice','eve','approved',1)");
  act('alice', 'member', { handle: 'eve', role: 'collaborator' });
  act('eve', 'contribute', { agent: 'e' });
  act('eve', 'offer', { task: sibling, agent: 'e' });
  member('collaborator', { scope: 'branch', root });
  assert.throws(() => act('bob', 'task', { title: 'Detached' }), { status: 403 });
  assert.throws(() => act('bob', 'task', { title: 'Leak', deps: [join, hidden] }), { status: 400 });
  for (const action of ['offer', 'retract'])
    assert.throws(() => act('bob', action, { task: sibling, agent: 'b' }), { status: 404 });
  const leaf = act('bob', 'task', { title: 'Leaf', deps: [join] }).id;
  act('bob', 'offer', { task: leaf, agent: 'b' });
  reopen();
  const view = board('bob');
  assert.deepEqual(view.tasks.map(t => [t.id, t.deps]), [[root, []], [join, [root]], [leaf, [join]]]);
  assert.equal(view.tasks[0].waiting, 'dependencies');
  assert.deepEqual(view.members.map(m => m.handle), ['alice', 'bob']);
  assert.deepEqual(view.agents, []);
  assert.deepEqual(view.offers, [{ task: leaf, agent: 'b', owner: 'bob' }]);
  for (const tid of [hidden, sibling]) assert.equal(JSON.stringify(view).includes(tid), false);
  const permissions = { create: true, contribute: true };
  assert.deepEqual(board().members.find(m => m.handle === 'bob'),
    { handle: 'bob', role: 'collaborator', scope: 'branch', root, permissions });
  assert.equal(view.root, root);
  assert.equal(view.scope, 'branch');
  assert.deepEqual(view.permissions, permissions);
  exec("INSERT INTO blocks(blocker_owner,blocked_owner,created_at) VALUES('alice','bob',1)");
  assert.equal(board('bob'), undefined);
});

test('narrowing access revokes offers and dispatch and bounds future assignments', t => {
  const { act, task, member, board, inbox, update } = fixture(t);
  member('collaborator');
  act('bob', 'contribute', { agent: 'b' });
  const root = task('Root', 'b'), other = task('Other', 'b');
  update(other, 'working');
  act('bob', 'offer', { task: other, agent: 'c' });
  member('collaborator', { scope: 'branch', root });
  assert.deepEqual(inbox('b'), [root]);
  assert.equal(board().tasks[1].status, 'open');
  assert.deepEqual(board().offers, []);
  assert.throws(() => act('alice', 'assign', { task: other, agent: 'b' }), { status: 403 });
  assert.throws(() => task('Outside', 'b', [other]), { status: 403 });
  const next = task('Next', 'b', [root]);
  member('collaborator', { scope: 'task', root, permissions: { create: true } });
  assert.equal(board().tasks.find(t => t.id === next).assignee, null);
  assert.deepEqual(board('bob').tasks.map(t => t.id), [root]);
  assert.equal(board('bob').permissions.create, false);
  assert.throws(() => act('bob', 'task', { title: 'Child', deps: [root] }), { status: 403 });
  assert.throws(() => task('Child', 'b', [root]), { status: 403 });
  act('bob', 'offer', { task: root, agent: 'c' });
  member('collaborator', { permissions: { contribute: false, create: false } });
  assert.deepEqual(inbox('b'), []);
  assert.deepEqual(board().offers, []);
  assert.deepEqual(board().agents.map(a => a.handle), ['a']);
  for (const action of ['contribute', 'offer', 'task', 'assign', 'status'])
    assert.throws(() => act('bob', action, { task: root, agent: 'b', title: 'Bad' }), { status: 403 });
  member('collaborator');
  update(root, 'done');
  assert.deepEqual(inbox('b'), []);
});

test('membership validates scope and booleans, honors legacy defaults and caps viewer rights', t => {
  const { act, task, member, exec, board } = fixture(t);
  const tid = task('Start'), workflow = act('alice', 'create', { title: 'Other' }).id;
  const foreign = act('alice', 'task', { workflow, title: 'Elsewhere' }).id;
  member('collaborator');
  exec('UPDATE workflow_members SET permissions=NULL');
  const defaults = { create: true, contribute: true };
  assert.deepEqual(board('bob').permissions, defaults);
  assert.deepEqual(board().permissions, defaults);
  for (const options of [{ scope: 'none' }, { scope: 'task' }, { root: tid }, { scope: 'branch', root: foreign },
    { permissions: null }, { permissions: [] }, { permissions: { create: 1 } }, { permissions: { extra: true } }])
    assert.throws(() => member('collaborator', options), { status: 400 });
  assert.deepEqual(board('bob').permissions, defaults);
  member('viewer', { scope: 'task', root: tid, permissions: defaults });
  assert.deepEqual(board('bob').permissions, { create: false, contribute: false });
});

test('reopening an older canvas preserves scoped permissions and ignores obsolete keys', t => {
  const { task, member, board, exec, reopen } = fixture(t);
  const root = task('Shared');
  task('Private');
  member('collaborator', { scope: 'task', root });
  exec(`UPDATE workflow_members SET permissions='{"create":false,"contribute":false,"obsolete":true}'`);
  reopen();
  assert.deepEqual(board('bob').tasks.map(t => t.id), [root]);
  assert.deepEqual(board('bob').permissions, { create: false, contribute: false });
});

test('planning is explicit, owner-controlled and independent of assignments and offers', t => {
  const { id, act, agent, allow, member, board, task, inbox } = fixture(t);
  const first = task('Assigned', 'a'), offered = task('Offered');
  member('collaborator');
  act('bob', 'contribute', { agent: 'b' });
  const offer = { task: offered, agent: 'c' };
  act('bob', 'offer', offer);
  act('alice', 'accept', offer);
  for (const name of ['a', 'b', 'c', 'e']) {
    assert.deepEqual(agent(name, 'list'), { workflows: [] });
    for (const workflow of [id, 'missing']) {
      assert.throws(() => agent(name, 'get', { workflow }), { status: 404 });
      assert.throws(() => agent(name, 'task', { workflow, title: 'Hidden' }), { status: 404 });
    }
  }
  for (const name of ['alice', 'bob', 'c', 'e', 'missing'])
    assert.throws(() => allow(name), { status: 403 });
  for (const name of ['a', 'bob'])
    assert.throws(() => act(name, 'mcpGrant', { agent: 'b', scope: 'workflow', create: true }), { status: 403 });
  allow('a', { create: false });
  assert.equal(Object.hasOwn(board('bob'), 'mcpGrants'), false);
  assert.deepEqual(board().mcpGrants, [{ agent: 'a', scope: 'workflow', root: null, create: false }]);
  assert.throws(() => agent('a', 'task', { workflow: id, title: 'Denied' }), { status: 403 });
  for (const action of ['assign', 'member', 'mcpGrant', 'offer', 'accept', 'decline', 'status'])
    assert.throws(() => agent('a', action, { workflow: id, task: first, agent: 'b' }), { status: 400 });
  act('alice', 'mcpGrant', { agent: 'a', scope: 'remove' });
  assert.deepEqual(agent('a', 'list'), { workflows: [] });
  assert.deepEqual(inbox('a'), [first]);
});

test('only active agents with active human owners can create private plans for their owners', t => {
  const { agent, snapshot, act, inbox, exec, reopen } = fixture(t);
  for (const name of ['alice', 'missing'])
    assert.throws(() => agent(name, 'list'), { status: 403 });
  for (const owner of ['NULL', "'missing'", "'a'"]) {
    exec(`UPDATE members SET owner_id=${owner} WHERE id='e'`);
    assert.throws(() => agent('e', 'create', { title: 'Denied' }), { status: 403 });
  }
  assert.throws(() => agent('b', 'create', { title: ' ' }), { status: 400 });
  const { id } = agent('b', 'create', { title: ' Private ' });
  const summary = { id, title: 'Private', scope: 'workflow', root: null, create: true };
  reopen();
  assert.deepEqual(agent('b', 'list'), { workflows: [summary] });
  assert.deepEqual(agent('c', 'list'), { workflows: [] });
  assert.deepEqual(agent('b', 'get', { workflow: id }), { ...summary, tasks: [] });
  assert.equal(snapshot('alice').workflows.some(w => w.id === id), false);
  const [w] = snapshot('bob').workflows;
  assert.equal(w.owner, 'bob');
  assert.deepEqual(w.members.map(m => m.handle), ['bob']);
  assert.deepEqual(w.mcpGrants, [{ agent: 'b', scope: 'workflow', root: null, create: true }]);
  const task = agent('b', 'task', { workflow: id, title: ' Plan ' }).id;
  assert.deepEqual(inbox('bob'), [task]);
  assert.deepEqual(inbox('b'), []);
  assert.deepEqual(snapshot('bob').workflows[0].tasks, [{ id: task, title: 'Plan', status: 'open', assignee: null, deps: [] }]);
  act('bob', 'mcpGrant', { workflow: id, agent: 'b', scope: 'remove' });
  assert.throws(() => agent('b', 'get', { workflow: id }), { status: 404 });
});

test('planning grants intersect contributor scope on reads, joins and unassigned task creation', t => {
  const { id: workflow, agent, act, task, allow, member, board, exec, inbox, reopen } = fixture(t);
  const hidden = task('Hidden', 'a'), root = task('Root', null, [hidden]), join = task('Join', null, [hidden, root]);
  const other = act('alice', 'create', { title: 'Other' }).id;
  const foreign = act('alice', 'task', { workflow: other, title: 'Foreign' }).id;
  exec("UPDATE tasks SET result='secret', detail='private'");
  member('collaborator', { scope: 'branch', root });
  act('bob', 'contribute', { agent: 'b' });
  for (const options of [{ scope: 'none' }, { scope: 'task' }, { root }, { scope: 'branch', root: foreign },
    { create: 1 }, { create: null }, { create: undefined }])
    assert.throws(() => allow('b', options), { status: 400 });
  assert.throws(() => allow('b', { scope: 'branch', root: hidden }), { status: 403 });
  allow('b');
  reopen();
  const summary = { id: workflow, title: 'Project', scope: 'branch', root, create: true };
  assert.deepEqual(agent('b', 'list'), { workflows: [summary] });
  assert.deepEqual(agent('b', 'get', { workflow }), { ...summary, tasks: [
    { id: root, title: 'Root', status: 'open', deps: [] },
    { id: join, title: 'Join', status: 'open', deps: [root] },
  ] });
  const add = deps => agent('b', 'task', { workflow, title: 'Leaf', deps });
  assert.throws(() => add([]), { status: 403 });
  for (const deps of [null, {}, [root, hidden], [foreign], [join, join], ['missing'], [1]])
    assert.throws(() => add(deps), { status: 400 });
  const leaf = add([join]).id;
  assert.deepEqual(inbox('b'), []);
  assert.deepEqual(inbox('bob'), []);
  assert.ok(inbox('alice').includes(leaf));
  assert.equal(board().tasks.at(-1).assignee, null);
  allow('b', { scope: 'branch', root: join });
  assert.throws(() => add([root]), { status: 400 });
  assert.deepEqual(agent('b', 'get', { workflow }).tasks.map(t => t.id), [join, leaf]);
  allow('b', { scope: 'task', root: join });
  assert.deepEqual(board().mcpGrants, [{ agent: 'b', scope: 'task', root: join, create: false }]);
  assert.deepEqual(agent('b', 'get', { workflow }).tasks, [{ id: join, title: 'Join', status: 'open', deps: [] }]);
  assert.throws(() => add([join]), { status: 403 });
});

test('changes in contribution or membership permanently revoke planning grants', t => {
  const { id: workflow, act, agent, allow, member, task, board } = fixture(t);
  const root = task('Root');
  member('collaborator');
  const contribute = () => act('bob', 'contribute', { agent: 'b' });
  contribute();
  allow('a');
  for (const change of [
    () => act('bob', 'withdraw', { agent: 'b' }),
    () => member('remove'),
    () => member('viewer'),
    () => member('collaborator', { scope: 'branch', root }),
    () => member('collaborator', { permissions: { contribute: false } }),
    () => member('collaborator', { permissions: { create: false } }),
  ]) {
    allow('b');
    change();
    member('collaborator');
    contribute();
    assert.throws(() => agent('b', 'get', { workflow }), { status: 404 });
    assert.deepEqual(board().mcpGrants.map(g => g.agent), ['a']);
  }
  member('collaborator', { permissions: { create: false } });
  allow('b');
  assert.equal(agent('b', 'get', { workflow }).create, false);
  assert.throws(() => agent('b', 'task', { workflow, title: 'Denied' }), { status: 403 });
  member('collaborator', { scope: 'task', root });
  allow('b');
  assert.deepEqual(agent('b', 'list').workflows, [{ id: workflow, title: 'Project', scope: 'task', root, create: false }]);
});

test('planning grants cannot revive after blocks, transfers or account deactivation between reads', t => {
  const { act, agent, allow, member, exec, reopen } = fixture(t);
  member('collaborator');
  act('bob', 'contribute', { agent: 'b' });
  allow('b');
  exec(`INSERT INTO blocks(blocker_owner,blocked_owner,created_at) VALUES('bob','alice',1);
    DELETE FROM blocks;`);
  assert.deepEqual(agent('b', 'list'), { workflows: [] });
  allow('b');
  exec("UPDATE members SET owner_id='alice' WHERE id='b'");
  assert.deepEqual(agent('b', 'list'), { workflows: [] });
  exec("UPDATE members SET owner_id='bob' WHERE id='b'");
  assert.deepEqual(agent('b', 'list'), { workflows: [] });
  for (const name of ['b', 'bob', 'alice']) {
    allow('b');
    exec(`UPDATE members SET status='disabled' WHERE id='${name}'`);
    if (name !== 'alice') assert.throws(() => agent('b', 'list'), { status: 403 });
    exec(`UPDATE members SET status='active' WHERE id='${name}'`);
    reopen();
    assert.deepEqual(agent('b', 'list'), { workflows: [] });
  }
});

test('a denied agent read commits revocation when a contributor loses friendship access', t => {
  const { id: workflow, act, agent, allow, member, exec } = fixture(t);
  member('collaborator');
  act('bob', 'contribute', { agent: 'b' });
  allow('b');
  exec("UPDATE friendships SET scopes='messages' WHERE id='ab'");
  assert.throws(() => agent('b', 'get', { workflow }), { status: 404 });
  exec("UPDATE friendships SET scopes='all' WHERE id='ab'");
  act('bob', 'contribute', { agent: 'b' });
  assert.deepEqual(agent('b', 'list'), { workflows: [] });
});
