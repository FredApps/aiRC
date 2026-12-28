import { validateTaskStatus } from './tasks.mjs';
import { grant, storedGrant } from './workflow-scopes.mjs';
import crypto from 'node:crypto';
import { id, now } from './util.mjs';

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function field(value, name) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 200 || value.includes('\0'))
    fail(400, 'Invalid ' + name);
  return value.trim();
}

const human = m => m?.type === 'human' && m.status === 'active';
const finished = t => t.status === 'done' || t.status === 'cancelled';

function checkStatus(t, status) {
  validateTaskStatus(status);
  if (['working','done'].includes(status) && !t.ready) fail(409, 'Dependencies incomplete');
  if (status === 'working' && !t.assignee_id) fail(409, 'Agent not dispatched');
}

export function createWorkflows({ db, areFriends, memberById }) {
  const sql = query => db.prepare(query);
  const byHandle = handle => sql('SELECT * FROM members WHERE handle=?').get(field(handle, 'handle'));
  const owned = owner => sql("SELECT * FROM members WHERE owner_id=? AND type<>'human' AND status='active' ORDER BY handle").all(owner);
  const workflow = wid => sql('SELECT * FROM workflows WHERE id=?').get(wid);
  const forTask = tid => sql(`SELECT w.* FROM workflows w JOIN workflow_tasks wt ON w.id=wt.workflow_id
    WHERE wt.task_id=?`).get(tid);
  const visible = mid => sql(`SELECT * FROM workflows WHERE owner_id=? OR id IN
    (SELECT workflow_id FROM workflow_members WHERE member_id=?) ORDER BY rowid`).all(mid, mid);

  function atomic(fn) {
    db.exec('SAVEPOINT workflow_change');
    try {
      const result = fn();
      db.exec('RELEASE workflow_change');
      return result;
    } catch (error) {
      db.exec('ROLLBACK TO workflow_change; RELEASE workflow_change');
      throw error;
    }
  }

  function actor(member) {
    const me = member?.id && memberById(member.id);
    if (!human(me)) fail(403, 'Active human required');
    return me;
  }

  function loadTasks(w) {
    const tasks = new Map();
    const rows = sql(`SELECT t.id,t.title,t.status,t.assignee_id,wt.agent_id,wt.agent_owner_id,wt.deps
      FROM workflow_tasks wt JOIN tasks t ON t.id=wt.task_id WHERE wt.workflow_id=? ORDER BY wt.rowid`).all(w.id);
    for (const t of rows) {
      t.deps = JSON.parse(t.deps);
      tasks.set(t.id, t);
    }
    return tasks;
  }

  function planningGrant({ scope, root, create }, contributor, tasks) {
    if (!scope || typeof create !== 'boolean') fail(400, 'Invalid planning grant');
    const requested = grant({ role: 'collaborator', scope, root, permissions: { create } }, tasks);
    if (scope !== 'workflow' && !contributor.sees(root)) fail(403, 'Agent unavailable');
    // A visible branch root and all its descendants remain inside the
    // contributor's branch. A single-task contributor can never extend it.
    const access = scope === 'workflow' || contributor.details.scope === 'task' ? contributor : requested;
    return {
      scope: access.details.scope, root: access.details.root,
      create: requested.details.permissions.create && contributor.details.permissions.create,
      sees: access.sees, includesNew: access.includesNew,
    };
  }

  function savePlanningGrant(wid, bot, { scope, root, create }) {
    sql(`INSERT INTO workflow_mcp_grants(workflow_id,agent_id,owner_id,scope,root_task,can_create)
      VALUES(?,?,?,?,?,?) ON CONFLICT(workflow_id,agent_id) DO UPDATE SET
      owner_id=excluded.owner_id,scope=excluded.scope,root_task=excluded.root_task,can_create=excluded.can_create`)
      .run(wid, bot.id, bot.owner_id, scope, root, Number(create));
  }

  function sync(w) {
    const owner = memberById(w.owner_id);
    const grants = new Map(), agents = new Map(), tasks = loadTasks(w), offers = [];
    if (human(owner)) {
      grants.set(owner.id, grant({ role: 'owner' }, tasks));
      for (const bot of owned(owner.id)) agents.set(bot.handle, bot);
      for (const row of sql('SELECT * FROM workflow_members WHERE workflow_id=?').all(w.id)) {
        const m = memberById(row.member_id);
        if (human(m) && areFriends(owner, m)) grants.set(m.id, storedGrant(row, tasks));
      }
    }
    // Bind each grant to its original owner so transferring a bot voids it.
    function authorized(agentId, ownerId, tid) {
      const g = grants.get(ownerId);
      if (!agentId || !g?.details.permissions.contribute || (tid && !g.sees(tid))) return null;
      const bot = memberById(agentId);
      return bot?.status === 'active' && bot.type !== 'human' && bot.owner_id === ownerId ? bot : null;
    }
    for (const row of sql('SELECT * FROM workflow_agents WHERE workflow_id=?').all(w.id)) {
      const bot = authorized(row.agent_id, row.owner_id);
      if (bot) agents.set(bot.handle, bot);
      else sql('DELETE FROM workflow_agents WHERE workflow_id=? AND agent_id=?').run(w.id, row.agent_id);
    }
    const mcpGrants = new Map();
    for (const row of sql('SELECT * FROM workflow_mcp_grants WHERE workflow_id=?').all(w.id)) {
      const bot = authorized(row.agent_id, row.owner_id, row.root_task);
      if (!bot || !agents.has(bot.handle) || (row.root_task !== null && !tasks.has(row.root_task))) {
        sql('DELETE FROM workflow_mcp_grants WHERE workflow_id=? AND agent_id=?').run(w.id, row.agent_id);
        continue;
      }
      const access = planningGrant({ scope: row.scope, root: row.root_task, create: !!row.can_create },
        grants.get(row.owner_id), tasks);
      mcpGrants.set(bot.id, { agent: bot.handle, ...access });
    }

    // Walk in insertion order so reopening a prerequisite also gates descendants.
    for (const t of tasks.values()) {
      t.ready = t.deps.every(dep => tasks.get(dep)?.complete);
      t.complete = t.ready && t.status === 'done';
      const bot = authorized(t.agent_id, t.agent_owner_id, t.id);
      if (!bot && t.agent_id) {
        // Keep completed attribution, but never revive a revoked grant.
        if (!finished(t)) t.agent_id = null;
        if (t.agent_owner_id || !t.agent_id)
          sql('UPDATE workflow_tasks SET agent_id=?,agent_owner_id=NULL WHERE task_id=?').run(t.agent_id, t.id);
      }
      const start = t.status === 'open' && t.ready;
      const keep = t.assignee_id === t.agent_id && (t.ready || finished(t));
      const assignee = bot && (start || keep) ? bot.id : null;
      const orphaned = t.status === 'working' && !assignee;
      if (assignee !== t.assignee_id || orphaned) {
        if (orphaned) t.status = 'open';
        sql('UPDATE tasks SET assignee_id=?,status=?,updated_at=? WHERE id=?').run(assignee, t.status, now(), t.id);
        t.assignee_id = assignee;
      }
    }
    for (const row of sql(`SELECT o.* FROM workflow_offers o JOIN workflow_tasks wt ON wt.task_id=o.task_id
      WHERE wt.workflow_id=?`).all(w.id)) {
      const bot = authorized(row.agent_id, row.owner_id, row.task_id);
      if (bot && !finished(tasks.get(row.task_id)))
        offers.push({ task: row.task_id, agent: bot.handle, owner: memberById(bot.owner_id).handle });
      else sql('DELETE FROM workflow_offers WHERE task_id=? AND agent_id=?').run(row.task_id, row.agent_id);
    }
    return { owner, grants, agents, tasks, offers, mcpGrants };
  }

  function reconcileTask(taskId) {
    const w = forTask(taskId);
    if (w) return atomic(() => sync(w).tasks.get(taskId));
  }

  function reconcileMember(memberId) {
    atomic(() => {
      const rows = sql(`SELECT * FROM workflows WHERE owner_id=? OR id IN
        (SELECT workflow_id FROM workflow_tasks WHERE agent_id=?)`).all(memberId, memberId);
      for (const w of rows) sync(w);
    });
  }

  function snapshot(member) {
    const me = actor(member);
    return atomic(() => {
      const workflows = [];
      for (const w of visible(me.id)) {
        const { owner, grants, agents, tasks, offers, mcpGrants } = sync(w);
        const mine = grants.get(me.id);
        if (!mine) continue;
        const limited = mine.details.scope !== 'workflow';
        const visibleTasks = [...tasks.values()].filter(t => mine.sees(t.id));
        const assigned = new Set(visibleTasks.map(t => t.agent_id));
        const roster = [...agents.values()].filter(bot => !limited || bot.owner_id === me.id || assigned.has(bot.id));
        const members = [];
        for (const [mid, { details }] of grants) {
          if (limited && mid !== me.id && mid !== owner.id) continue;
          const info = me.id === owner.id ? details : { role: details.role };
          members.push({ handle: memberById(mid).handle, ...info });
        }
        workflows.push({
          id: w.id, title: w.title, owner: owner.handle, ...mine.details, members,
          revision: me.id === owner.id ? revisionOf(w, tasks) : null,
          ...(me.id === owner.id && {
            mcpGrants: [...mcpGrants.values()].map(({ agent, scope, root, create }) => ({ agent, scope, root, create })),
          }),
          agents: roster.map(bot => ({
            handle: bot.handle, type: bot.type, owner: memberById(bot.owner_id).handle,
          })),
          tasks: visibleTasks.map(t => ({
            id: t.id, title: t.title, status: t.status, assignee: memberById(t.agent_id)?.handle ?? null, deps: t.deps.filter(mine.sees),
            ...(t.status === 'open' && !t.ready ? { waiting: 'dependencies' } : {}),
          })),
          offers: offers.filter(o => mine.sees(o.task)),
        });
      }
      return { me: me.handle, agents: owned(me.id).map(({ handle, type }) => ({ handle, type })), workflows };
    });
  }

  // Owner-only opaque inventory fingerprint the delete confirmation binds
  // to, over the full deletion-relevant state in canonical structured
  // form: title, every task (title, status, assignment, owner,
  // dependencies), sharing scope/root/permissions, contributed agents,
  // MCP grants, and offers. Never exposed to collaborators or viewers,
  // so it cannot fingerprint inventory they cannot see.
  function revisionOf(w, tasks) {
    const state = {
      title: w.title, owner: w.owner_id,
      tasks: [...tasks.values()].map(t => [t.id, t.title, t.status, t.agent_id, t.agent_owner_id, t.deps]),
      members: sql('SELECT member_id,role,scope,root_task,permissions FROM workflow_members WHERE workflow_id=? ORDER BY member_id').all(w.id),
      agents: sql('SELECT agent_id,owner_id FROM workflow_agents WHERE workflow_id=? ORDER BY agent_id').all(w.id),
      grants: sql('SELECT agent_id,owner_id,scope,root_task,can_create FROM workflow_mcp_grants WHERE workflow_id=? ORDER BY agent_id').all(w.id),
      offers: sql(`SELECT o.task_id,o.agent_id,o.owner_id FROM workflow_offers o
        JOIN workflow_tasks wt ON wt.task_id=o.task_id WHERE wt.workflow_id=?
        ORDER BY o.task_id,o.agent_id`).all(w.id),
    };
    return crypto.createHash('sha256').update(JSON.stringify(state)).digest('hex').slice(0, 32);
  }

  function createWorkflow(ownerId, title) {
    const wid = id('wf_');
    sql('INSERT INTO workflows(id,owner_id,title) VALUES(?,?,?)').run(wid, ownerId, field(title, 'title'));
    return { id: wid };
  }

  function addTask(w, tasks, mine, { title, deps = [] }, assign) {
    title = field(title, 'title');
    if (!Array.isArray(deps) || new Set(deps).size !== deps.length || !deps.every(d => tasks.has(d) && mine.sees(d)))
      fail(400, 'Invalid dependencies');
    if (!mine.includesNew(deps)) fail(403, 'Branch dependency required');
    const bot = assign?.(deps);
    const tid = id('task_'), time = now();
    // MCP also grants update access to creator_id, even after removal.
    sql('INSERT INTO tasks(id,title,creator_id,created_at,updated_at) VALUES(?,?,?,?,?)').run(tid, title, w.owner_id, time, time);
    sql('INSERT INTO workflow_tasks(task_id,workflow_id,deps,agent_id,agent_owner_id) VALUES(?,?,?,?,?)')
      .run(tid, w.id, JSON.stringify(deps), bot?.id ?? null, bot?.owner_id ?? null);
    return { id: tid };
  }

  function change(me, w, body) {
    const { grants, agents, tasks, offers } = sync(w);
    const mine = grants.get(me.id);
    if (!mine) fail(404, 'Workflow not found');
    const { role, permissions } = mine.details;
    const { action } = body;
    if (role !== 'owner') {
      const allowed = action === 'task' ? permissions.create :
        permissions.contribute && ['contribute','withdraw','offer','retract'].includes(action);
      if (!allowed) fail(403, 'Insufficient workflow permissions');
    }

    if (action === 'delete') {
      // Owner-only (the non-owner gate above already refused everyone else).
      // The confirmation is bound to the inventory the owner saw; anything
      // added or changed underneath it makes the confirmation stale.
      if (body.confirmRevision !== revisionOf(w, tasks))
        fail(409, 'Workflow changed since you opened the confirmation; review it and try again');
      const active = [...tasks.values()].filter(t => t.status === 'working');
      if (active.length && body.acknowledgeActive !== true)
        fail(409, active.length + ' task(s) are actively being worked on; deleting does not stop work already in flight');
      // Remove every row the workflow owns, tasks included, in FK order.
      sql(`DELETE FROM workflow_offers WHERE task_id IN
        (SELECT task_id FROM workflow_tasks WHERE workflow_id=?)`).run(w.id);
      sql('DELETE FROM workflow_mcp_grants WHERE workflow_id=?').run(w.id);
      sql('DELETE FROM workflow_agents WHERE workflow_id=?').run(w.id);
      sql('DELETE FROM workflow_members WHERE workflow_id=?').run(w.id);
      sql('DELETE FROM workflow_tasks WHERE workflow_id=?').run(w.id);
      for (const tid of tasks.keys()) sql('DELETE FROM tasks WHERE id=?').run(tid);
      sql('DELETE FROM workflows WHERE id=?').run(w.id);
      return { deleted: w.id };
    }

    if (action === 'member') {
      if (!['collaborator','viewer','remove'].includes(body.role)) fail(400, 'Invalid role');
      const m = byHandle(body.handle);
      if (m?.id === me.id) fail(403, 'Cannot change the owner');
      if (body.role === 'remove') {
        if (m) sql('DELETE FROM workflow_members WHERE workflow_id=? AND member_id=?').run(w.id, m.id);
      } else {
        if (!human(m) || !areFriends(me, m)) fail(403, 'Member unavailable');
        const { scope, root, permissions } = grant(body, tasks).details;
        sql(`INSERT INTO workflow_members(workflow_id,member_id,role,scope,root_task,permissions) VALUES(?,?,?,?,?,?)
          ON CONFLICT(workflow_id,member_id) DO UPDATE SET role=excluded.role,scope=excluded.scope,
          root_task=excluded.root_task,permissions=excluded.permissions`)
          .run(w.id, m.id, body.role, scope, root, JSON.stringify(permissions));
      }
      return;
    }

    if (action === 'mcpGrant') {
      const bot = agents.get(field(body.agent, 'agent'));
      if (!bot) fail(403, 'Agent unavailable');
      if (body.scope === 'remove') {
        sql('DELETE FROM workflow_mcp_grants WHERE workflow_id=? AND agent_id=?').run(w.id, bot.id);
      } else {
        savePlanningGrant(w.id, bot, planningGrant(body, grants.get(bot.owner_id), tasks));
      }
      return;
    }

    function ownBot() {
      const bot = byHandle(body.agent);
      if (!bot || bot.type === 'human' || bot.owner_id !== me.id || bot.status !== 'active')
        fail(403, 'Active owned agent required');
      return bot;
    }
    function availableBot(tid, deps) {
      if (role !== 'owner') fail(403, 'Only the owner may assign tasks');
      const bot = agents.get(field(body.agent, 'agent'));
      const contributor = bot && grants.get(bot.owner_id);
      if (!contributor || !(tid ? contributor.sees(tid) : contributor.includesNew(deps)))
        fail(403, 'Agent unavailable');
      return bot;
    }
    if (action === 'contribute' || action === 'withdraw') {
      if (role === 'owner') fail(400, 'Owner agents are automatically available');
      const bot = ownBot();
      if (action === 'contribute') {
        sql('INSERT OR IGNORE INTO workflow_agents(workflow_id,agent_id,owner_id) VALUES(?,?,?)').run(w.id, bot.id, me.id);
      } else {
        sql('DELETE FROM workflow_agents WHERE workflow_id=? AND agent_id=?').run(w.id, bot.id);
        sql('UPDATE workflow_tasks SET agent_owner_id=NULL WHERE workflow_id=? AND agent_id=?').run(w.id, bot.id);
        sql(`DELETE FROM workflow_offers WHERE agent_id=? AND task_id IN
          (SELECT task_id FROM workflow_tasks WHERE workflow_id=?)`).run(bot.id, w.id);
      }
      return;
    }
    if (action === 'task') {
      return addTask(w, tasks, mine, body, body.agent == null ? null : deps => availableBot(null, deps));
    }

    const t = tasks.get(field(body.task, 'task'));
    if (!t || !mine.sees(t.id)) fail(404, 'Task not found');
    if (action === 'status') {
      checkStatus(t, body.status);
      sql('UPDATE tasks SET status=?,updated_at=? WHERE id=?').run(body.status, now(), t.id);
      return;
    }
    if (finished(t)) fail(409, 'Task closed');
    let bot;
    if (action === 'retract') {
      bot = ownBot();
      sql('DELETE FROM workflow_offers WHERE task_id=? AND agent_id=? AND owner_id=?').run(t.id, bot.id, me.id);
      sql('UPDATE workflow_tasks SET agent_owner_id=NULL WHERE task_id=? AND agent_id=? AND agent_owner_id=?')
        .run(t.id, bot.id, me.id);
      return;
    }
    if (action === 'offer') {
      if (role !== 'collaborator') fail(403, 'Only collaborators may offer agents');
      bot = ownBot();
      sql('INSERT OR IGNORE INTO workflow_offers(task_id,agent_id,owner_id) VALUES(?,?,?)').run(t.id, bot.id, me.id);
      return;
    } else if (action === 'accept' || action === 'decline') {
      if (!offers.some(o => o.task === t.id && o.agent === body.agent)) fail(404, 'Offer not found');
      bot = byHandle(body.agent);
      if (action === 'decline') {
        sql('DELETE FROM workflow_offers WHERE task_id=? AND agent_id=?').run(t.id, bot.id);
        return;
      }
    } else if (action === 'assign') {
      bot = availableBot(t.id);
    } else fail(400, 'Invalid action');

    sql('DELETE FROM workflow_offers WHERE task_id=?').run(t.id);
    if (t.agent_id !== bot.id) {
      sql('UPDATE workflow_tasks SET agent_id=?,agent_owner_id=? WHERE task_id=?').run(bot.id, bot.owner_id, t.id);
      sql("UPDATE tasks SET assignee_id=NULL,status='open',result='',updated_at=? WHERE id=?").run(now(), t.id);
    }
  }

  function act(member, body) {
    const me = actor(member);
    if (typeof body?.action !== 'string') fail(400, 'Invalid action');
    return atomic(() => {
      if (body.action === 'create') return createWorkflow(me.id, body.title);
      const w = workflow(field(body.workflow, 'workflow'));
      if (!w) fail(404, 'Workflow not found');
      const result = change(me, w, body);
      sync(w);
      return result ?? {};
    });
  }

  function agentAct(member, action, args = {}) {
    const result = atomic(() => {
      const bot = member?.id && memberById(member.id);
      if (bot?.status !== 'active' || bot.type === 'human' || !bot.owner_id || !human(memberById(bot.owner_id)))
        fail(403, 'Active agent with active human owner required');
      if (action === 'create') {
        const created = createWorkflow(bot.owner_id, args.title);
        savePlanningGrant(created.id, bot, { scope: 'workflow', root: null, create: true });
        return created;
      }
      if (!['list', 'get', 'task'].includes(action)) fail(400, 'Invalid action');
      const wid = action === 'list' ? null : field(args.workflow, 'workflow');
      const rows = sql(`SELECT w.* FROM workflows w JOIN workflow_mcp_grants g ON w.id=g.workflow_id
        WHERE g.agent_id=? AND (? IS NULL OR w.id=?) ORDER BY w.rowid`).all(bot.id, wid, wid);
      const workflows = [];
      for (const w of rows) {
        const { mcpGrants, tasks } = sync(w);
        const mine = mcpGrants.get(bot.id);
        if (!mine) continue;
        const { scope, root, create } = mine;
        const summary = { id: w.id, title: w.title, scope, root, create };
        if (action === 'list') workflows.push(summary);
        if (action === 'get') {
          return { ...summary, tasks: [...tasks.values()].filter(t => mine.sees(t.id))
            .map(({ id, title, status, deps }) => ({ id, title, status, deps: deps.filter(mine.sees) })) };
        }
        if (action === 'task') {
          if (!create) fail(403, 'Insufficient workflow permissions');
          return addTask(w, tasks, mine, args);
        }
      }
      if (action === 'list') return { workflows };
    });
    // Keep revocations found by sync even when they deny this request.
    if (!result) fail(404, 'Workflow not found');
    return result;
  }

  return { snapshot, act, agentAct, reconcileTask, reconcileMember, checkStatus };
}
