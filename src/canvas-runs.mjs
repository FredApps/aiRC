import { randomBytes } from 'node:crypto';
import { id } from './util.mjs';
import { redactSecrets } from './audit.mjs';

const live = "state IN ('pending','queued','running')";
const providers = ['codex','claude'];
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const leaseMs = 20000;
const queueMs = 30 * 60000;

export function createRuns({db, now, sha, memberById, bridges, workflows}) {
  const hosts = new Map();
  const sql = query => db.prepare(query);
  const details = `SELECT r.*, wt.workflow_id, wt.agent_id, t.status, w.owner_id
    FROM canvas_runs r JOIN workflow_tasks wt ON wt.task_id=r.task_id
    JOIN tasks t ON t.id=r.task_id JOIN workflows w ON w.id=wt.workflow_id`;
  const machine = host => sql('SELECT id,owner_id,label FROM bridges WHERE id=?').get(host);
  const access = (mid, row) => workflows.access(memberById(mid), row.workflow_id, row.task_id);
  const permitted = (a, key) => a?.role === 'owner' || (a?.role === 'collaborator' && a.permissions[key]);

  function mayApprove(member, row, rights) {
    if (member.id === row.requester) return false;
    if (row.host_owner !== row.owner_id) return rights?.role === 'owner';
    return rights?.role === 'owner' || (!row.writable && permitted(rights, 'approve'));
  }

  const unmet = sql(`WITH RECURSIVE deps(id) AS (
    SELECT value FROM workflow_tasks,json_each(deps) WHERE task_id=?
    UNION SELECT j.value FROM deps d JOIN workflow_tasks w ON w.task_id=d.id,json_each(w.deps) j
  ) SELECT 1 FROM deps d JOIN tasks t ON t.id=d.id WHERE t.status!='done' LIMIT 1`);
  function authorized(row) {
    if (row.state === 'running' && unmet.get(row.task_id)) return false;
    if (row.agent_id || row.status !== (row.state==='running' ? 'working' : 'open') ||
        machine(row.host_id)?.owner_id !== row.host_owner) return false;
    const request = access(row.requester, row);
    const own = row.requester === row.host_owner;
    if (!permitted(request, own ? 'contribute' : 'run')) return false;
    if (row.state === 'pending') return true;
    if (own && request.role === 'owner') return true;
    const approver = memberById(row.approver);
    return approver && mayApprove(approver, row, access(approver.id, row));
  }

  function end(row, state, output = '') {
    sql('UPDATE canvas_runs SET state=?,output=?,lease_hash=NULL WHERE id=?').run(state, output, row.id);
    if (row.state === 'running') {
      sql("UPDATE tasks SET status=?,updated_at=? WHERE id=? AND status='working'")
        .run(state === 'done' ? 'done' : 'blocked', now(), row.task_id);
    }
  }
  // Never replay a lost lease. An interrupted process may already have made changes.
  function reconcile() {
    for (const [host, entry] of hosts)
      if (entry.until <= now() || !machine(host)) hosts.delete(host);
    for (const row of sql(details + ' WHERE ' + live).all()) {
      if (row.expires <= now()) end(row, 'expired');
      else if (!authorized(row)) end(row, 'cancelled');
    }
  }
  function targets(member, w) {
    const result = [];
    for (const [host, info] of hosts) {
      const m = machine(host);
      if (!m) continue;
      const mine = m.owner_id === member.id;
      if (!(mine ? permitted(w,'contribute') : permitted(w,'run') && memberById(m.owner_id)?.handle === w.owner)) continue;
      for (const provider of info.providers) {
        result.push({host, provider, model:info.models[provider], label:mine ? m.label : '@'+w.owner,
          write:mine && info.write, mine, capacity:bridges.runCapacity(host,provider)});
      }
    }
    return result;
  }

  function snapshot(member) {
    reconcile();
    const data = workflows.snapshot(member);
    for (const w of data.workflows) {
      w.targets = targets(member,w);
      for (const task of w.tasks) {
        const row = sql(details + ' WHERE r.task_id=? ORDER BY r.rowid DESC LIMIT 1').get(task.id);
        if (!row) continue;
        const active = ['pending','queued','running'].includes(row.state);
        const approve = row.state === 'pending' && mayApprove(member,row,w);
        const involved = [row.host_owner,row.requester].includes(member.id);
        task.run = {id:row.id, provider:row.provider, model:row.model, state:row.state, write:!!row.writable,
          requester:memberById(row.requester)?.handle, hostOwner:memberById(row.host_owner)?.handle,
          approve, cancel:active && (involved || approve || w.role==='owner')};
        if (row.host_owner === member.id) task.run.machine = machine(row.host_id)?.label;
        if (row.state === 'queued' && !hosts.has(row.host_id)) task.run.waiting = 'runner';
        if (involved || approve || w.role==='owner') task.run.prompt = row.prompt;
        if (row.output && (member.id===row.host_owner || permitted(w,'output'))) task.run.output = row.output;
        if (row.state==='queued' && ['paused','unknown'].includes(bridges.runCapacity(row.host_id,row.provider)))
          task.run.waiting = 'capacity';
      }
    }
    return data;
  }

  function act(member, body) {
    reconcile();
    const {workflow,task,action} = body;
    if (typeof workflow !== 'string' || typeof task !== 'string') fail('Missing task');
    const rights = workflows.access(member,workflow,task);
    if (!rights) fail('Task unavailable',404);
    const row = sql(details+' WHERE r.task_id=? AND wt.workflow_id=? AND '+live).get(task,workflow);
    if (action === 'run') {
      if (row) fail('Task already has a run',409);
      const t = sql(`SELECT t.title,t.status,wt.agent_id,w.owner_id FROM workflow_tasks wt JOIN tasks t
        ON wt.task_id=t.id JOIN workflows w ON w.id=wt.workflow_id WHERE t.id=? AND w.id=?`).get(task,workflow);
      if (!t || t.agent_id || t.status !== 'open') fail('Choose an open, unassigned task',409);
      const info = hosts.get(body.host);
      if (!info || !info.providers.includes(body.provider)) fail('Runner unavailable',409);
      const m = machine(body.host);
      const mine = m.owner_id === member.id;
      if (!permitted(rights, mine ? 'contribute' : 'run') || (!mine && m.owner_id !== t.owner_id))
        fail('Cannot request this runner',403);
      if (body.write !== undefined && typeof body.write !== 'boolean') fail('Invalid write permission');
      if (body.write && (!mine || !info.write)) fail('Write access is disabled',403);
      const prompt = body.prompt;
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length>8000 || prompt.includes('\0')) fail('Invalid instructions');
      const immediate = mine && rights.role === 'owner';
      const job = id('run_');
      sql(`INSERT INTO canvas_runs(id,task_id,host_id,host_owner,requester,approver,provider,model,prompt,writable,state,expires,created_at,instance)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(job, task, m.id, m.owner_id, member.id, immediate ? member.id : null,
          body.provider, info.models[body.provider], prompt.trim(), body.write ? 1 : 0, immediate?'queued':'pending', now()+queueMs, now(), info.instance);
      return {id:job};
    }
    if (!row || row.id !== body.run) fail('Run unavailable',409);
    const approve = row.state === 'pending' && mayApprove(member,row,rights);
    if (action === 'approveRun' && approve) {
      sql("UPDATE canvas_runs SET approver=?,state='queued' WHERE id=?").run(member.id,row.id);
    } else if (action === 'cancelRun' && (approve || rights.role==='owner' || [row.requester,row.host_owner].includes(member.id))) {
      end(row,'cancelled');
    } else fail('Run action denied',403);
    return {ok:true};
  }

  function worker(host, body) {
    if (body.action === 'claim') {
      const {providers:enabled,models,slots,write,instance} = body;
      if (typeof instance !== 'string' || !/^[a-f0-9-]{36}$/.test(instance)) fail('Missing runner instance');
      if (!Array.isArray(enabled) || !enabled.length || enabled.length>2 || !enabled.every(p=>providers.includes(p) &&
          typeof models?.[p]==='string' && /^[a-zA-Z0-9_.:\[\]-]{1,96}$/.test(models[p])) ||
          !Number.isInteger(slots) || slots<1 || slots>4 || typeof write!=='boolean') fail('Invalid runner settings');
      // Restarting the bridge may change its project or account. Never send an
      // earlier prompt to another process that happens to share its token.
      sql(`UPDATE canvas_runs SET state='cancelled' WHERE host_id=? AND instance IS NOT ?
        AND state IN ('pending','queued')`).run(host,instance);
      hosts.set(host,{providers:enabled,models,write,instance,slots,until:now()+leaseMs});
      const running = sql("SELECT count(*) AS n FROM canvas_runs WHERE host_id=? AND state='running'").get(host);
      if (running.n>=slots) return {job:null};
      for (const row of sql(details+" WHERE r.host_id=? AND r.state='queued' ORDER BY r.rowid").all(host)) {
        if (!enabled.includes(row.provider) || models[row.provider]!==row.model || (row.writable && !write)) continue;
        if (!['available','low'].includes(bridges.runCapacity(host,row.provider))) continue;
        if (unmet.get(row.task_id)) continue;
        const lease = 'airc_lease_'+randomBytes(32).toString('base64url');
        sql("UPDATE canvas_runs SET state='running',lease_hash=?,expires=? WHERE id=?").run(sha(lease), now()+leaseMs,row.id);
        sql("UPDATE tasks SET status='working',updated_at=? WHERE id=?").run(now(),row.task_id);
        return {job:{id:row.id,lease,provider:row.provider,prompt:row.prompt,write:!!row.writable}};
      }
      return {job:null};
    }
    const row = typeof body.id==='string' && sql(details+" WHERE r.host_id=? AND r.id=? AND r.state='running'").get(host,body.id);
    if (!row || typeof body.lease!=='string' || sha(body.lease)!==row.lease_hash) fail('Run lease ended',409);
    if (body.action==='heartbeat') {
      sql('UPDATE canvas_runs SET expires=? WHERE id=?').run(now()+leaseMs,row.id);
      if (hosts.has(host)) hosts.get(host).until=now()+leaseMs;
    } else if (body.action==='finish' && typeof body.success==='boolean' && typeof body.output==='string') {
      end(row,body.success?'done':'failed',redactSecrets(body.output.slice(0,16000)));
      workflows.reconcile(row.task_id);
    } else fail('Invalid run action');
    return {ok:true};
  }
  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = operation();
      db.exec('COMMIT');
      return value;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  function machines(member) {
    const data = bridges.snapshot(member);
    for (const host of data.hosts) {
      const info = hosts.get(host.id);
      if (!info || info.until <= now()) continue;
      host.runner = { write:info.write, slots:info.slots,
        models:info.providers.map(provider => ({provider, model:info.models[provider]})) };
    }
    return data;
  }
  return { snapshot, reconcile, machines,
    act:(member, body) => transaction(() => act(member, body)),
    worker:(host, body) => {
      reconcile();
      return transaction(() => worker(host, body));
    }
  };
}
