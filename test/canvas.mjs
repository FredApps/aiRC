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
import { createBridges } from '../src/bridges.mjs';
import { makeSha } from '../src/util.mjs';
import { redactSecrets } from '../src/audit.mjs';

const sha = makeSha('fixture');
const sessionSecret = 'fixture-session';
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'airc-canvas-'));
  const db = openDb(root, join(root, 'media'));
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  db.exec(`INSERT INTO members(id,handle,display_name,type,owner_id,created_at) VALUES
    ('a','anna','Anna','human',NULL,1),('b','bob','Bob','human',NULL,1),('c','agent','Agent','dot','b',1);
    INSERT INTO friendships(id,from_owner,to_owner,status,created_at) VALUES('f','a','b','approved',1)`);
  return { db, root };
}

test('bridge credentials are write-only and reserves fail closed until fresh data arrives', t => {
  const { db } = fixture(t);
  let time = Date.now();
  const bridges = createBridges({db, sha, now: () => time});
  const owner = {id:'b'}, bot = {id:'c', owner_id:'b'};
  const {token} = bridges.act(owner, {action:'pair', label:'Laptop'});
  assert(!redactSecrets(token).includes(token));
  const host = bridges.authorize('Bearer ' + token);
  const rule = {action:'limit', host, agent:'agent', provider:'claude', short:20, weekly:30};
  assert.throws(() => bridges.act({id:'a'}, rule));
  bridges.act(owner, rule);
  assert.equal(bridges.capacity(bot), 'unknown');
  const w = {provider:'claude', remaining:25, minutes:300, resetAt:time+500000};
  const session = {id:'opaque',provider:'claude',state:'working',prompt:'private'};
  const report = {sessions:[session], windows:[w]};
  bridges.report(host, report);
  assert.equal(bridges.capacity(bot), 'low');
  assert(!JSON.stringify(bridges.snapshot(owner)).includes('private'));
  assert.throws(() => bridges.report(host, {sessions:[],windows:[{...w,remaining:-1}]}));
  report.windows.push({...w,minutes:10080,remaining:30});
  bridges.report(host, report);
  assert.equal(bridges.capacity(bot), 'paused');
  time += 180001;
  assert.equal(bridges.capacity(bot), 'unknown');
  assert.equal(bridges.snapshot(owner).hosts[0].online,false);
  bridges.act(owner,{action:'revoke',host});
  assert.throws(() => bridges.authorize('Bearer '+token), {status:401});
  assert.throws(() => bridges.report(host, report), {status:401});
  assert.equal(bridges.capacity(bot),'unknown');
  bridges.act(owner,{...rule,host:null});
  assert.equal(bridges.capacity(bot),'available');
});

test('canvas access, contribution, reserve hold and release through MCP', async t => {
  const {db,root} = fixture(t);
  const {signSession} = createAuth({db,sha,sessionSecret,now:Date.now});
  const anna = {cookie:'airc_session='+signSession('a')}, bob = {cookie:'airc_session='+signSession('b')};
  const key = 'airc_live_fixture';
  db.prepare("INSERT INTO api_keys(id,member_id,key_hash,scopes,created_at) VALUES('test','c',?,'airc:read airc:reply',1)").run(sha(key));
  const agent = {authorization:'Bearer '+key};
  const socket = createServer().listen(0,'127.0.0.1');
  await once(socket,'listening');
  const port = socket.address().port;
  await new Promise(resolve=>socket.close(resolve));
  const base = 'http://127.0.0.1:'+port+'/airc';
  const child = spawn(process.execPath,['src/server.mjs'],{env:{...fixtureEnv(),DATA_DIR:root,MEDIA_DIR:join(root,'media'),
    BASE_URL:base,PORT:String(port),PEPPER:'fixture',SESSION_SECRET:sessionSecret,ADMIN_PASSWORD:'fixture-test-password'}});
  const exit = once(child,'exit');
  try {
    for(let i=0;i<80;i++) {
      try { if((await fetch(base+'/health')).ok) break; } catch {}
      if(child.exitCode!==null) throw Error(child.stderr.read()?.toString());
      await wait(100);
    }
    async function request(path, headers, body, status=200) {
      const res=await fetch(base+path,{headers:{'content-type':'application/json',...headers},
        method:body?'POST':'GET',body:body ? JSON.stringify(body) : undefined,redirect:'manual'});
      const data=await res.json();
      assert.equal(res.status,status,JSON.stringify(data));
      return data;
    }
    const canvas=(user,body,status)=>request('/api/canvas',user,body,status);
    const bridge=(user,body,status)=>request('/api/bridge',user,body,status);
    const mcp=async(name,args={})=>{
      const {result}=await request('/mcp',agent,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
      assert(!result.isError,result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    await canvas({},null,401);
    await canvas(agent,null,403);
    await bridge(agent,null,403);
    await canvas({...anna,origin:'https://example.org'},{action:'create',title:'test'},403);
    const {id:workflow}=await canvas(anna,{action:'create',title:'Release'});
    assert.equal((await canvas(bob)).workflows.length,0);
    await canvas(anna,{workflow,action:'member',handle:'bob',role:'collaborator'});
    await canvas(bob,{workflow,action:'contribute',agent:'agent'});
    const {token}=await bridge(bob,{action:'pair',label:'Laptop'});
    const reporter={authorization:'Bearer '+token};
    await bridge(reporter,null,401);
    const host=(await bridge(bob)).hosts[0].id;
    await bridge(bob,{action:'limit',agent:'agent',host,provider:'codex',weekly:30,short:20});
    const report=remaining=>request('/api/bridge/report',reporter,{sessions:[],windows:[
      {provider:'codex',minutes:10080,remaining,resetAt:Date.now()+600000}]});
    await report(20);
    const {id:task}=await canvas(anna,{workflow,action:'task',title:'Check release',agent:'agent'});
    assert.equal((await mcp('airc_tasks')).tasks.length,0);
    assert.equal((await bridge(anna)).hosts.length,0);
    const view=(await canvas(anna)).workflows[0];
    assert.equal(view.agents[0].capacity,'paused');
    assert(!JSON.stringify(view).includes('remaining'));
    await report(35);
    assert.equal((await mcp('airc_tasks')).tasks[0].id,task);
    await mcp('airc_task_update',{id:task,status:'working'});
    await report(10);
    assert.equal((await mcp('airc_tasks')).tasks[0].status,'working');
    await canvas(anna,{workflow,action:'member',handle:'bob',role:'remove'});
    assert.equal((await mcp('airc_tasks')).tasks.length,0);
    assert.equal((await canvas(bob)).workflows.length,0);

    // A report credential must never be usable to retrieve instructions.
    const claim = {action:'claim',instance:crypto.randomUUID(), providers:['codex'], models:{codex:'default'}, slots:1, write:false};
    await request('/api/bridge/run',reporter,claim,401);
    async function pair(user) {
      const {token} = await bridge(user,{action:'pair',label:'Runner',execution:true});
      const credentials = {authorization:'Bearer '+token};
      const worker = (body,status) => request('/api/bridge/run',credentials,body,status);
      assert.equal((await worker(claim)).job,null);
      const host = (await bridge(user)).hosts.find(h=>h.execution).id;
      return {host,worker,credentials};
    }
    const owner = await pair(anna), guest = await pair(bob);
    const add = async (title,deps=[]) => (await canvas(anna,{workflow,action:'task',title,deps})).id;
    const first = await add('Prerequisite'), second = await add('Review',[first]);
    const read = async (user,id=second) => (await canvas(user)).workflows[0].tasks.find(t=>t.id===id);
    const grant = permissions => canvas(anna,{workflow,action:'member',handle:'bob',role:'collaborator',
      scope:'task',root:second,permissions});
    await grant({});
    const job = {workflow,task:second,action:'run',host:owner.host,provider:'codex',prompt:'Review this change'};
    await canvas(bob,job,403);
    await canvas(anna,{...job,write:true},403);
    await grant({run:true,approve:true});
    await canvas(bob,{...job,task:first},404);
    await canvas(bob,{...job,write:true},403);
    const {id:run} = await canvas(bob,job);
    const approval = {workflow,task:second,action:'approveRun',run};
    await canvas(bob,approval,403);
    assert.equal((await read(anna)).run.approve,true);
    await canvas(anna,approval);
    await canvas(anna,job,409);
    assert.equal((await owner.worker(claim)).job,null);
    await bridge(anna,{action:'runLimit',host:owner.host,enabled:true,short:20,weekly:30});
    await canvas(anna,{workflow,action:'status',task:first,status:'done'});
    assert.equal((await read(anna)).run.waiting,'capacity');
    assert.equal((await owner.worker(claim)).job,null);
    await request('/api/bridge/report',owner.credentials,{sessions:[],windows:[
      {provider:'codex',minutes:300,remaining:60,resetAt:Date.now()+60000}]});
    const {job:started} = await owner.worker(claim);
    assert.equal(started.prompt,job.prompt);
    assert.equal((await read(anna)).status,'working');
    const beat = {action:'heartbeat',id:started.id,lease:started.lease};
    await guest.worker(beat,409);
    await owner.worker({...beat,lease:'wrong'},409);
    await owner.worker(beat);
    await owner.worker({...beat,action:'finish',success:true,output:'Ready'});
    await owner.worker(beat,409);
    assert.equal((await read(anna)).status,'done');
    assert.equal((await read(bob)).run.output,undefined);
    await grant({output:true});
    assert.equal((await read(bob)).run.output,'Ready');

    await canvas(anna,{workflow,task:second,action:'status',status:'open'});
    await guest.worker({...claim,write:true});
    const offer = await canvas(bob,{...job,host:guest.host,write:true});
    assert.equal((await guest.worker(claim)).job,null);
    await canvas(anna,{...approval,run:offer.id});
    assert.equal((await guest.worker(claim)).job,null);
    const {job:accepted} = await guest.worker({...claim,write:true});
    assert.equal(accepted.write,true);
    await canvas(anna,{workflow,action:'member',handle:'bob',role:'remove'});
    await guest.worker({action:'heartbeat',id:accepted.id,lease:accepted.lease},409);
    assert.equal((await read(anna)).run.state,'cancelled');
    assert.equal((await read(anna)).status,'blocked');

    await canvas(anna,{workflow,task:second,action:'status',status:'open'});
    await canvas(anna,job);
    const restarted = {...claim,instance:crypto.randomUUID()};
    assert.equal((await owner.worker(restarted)).job,null);
    assert.equal((await read(anna)).run.state,'cancelled');
    await canvas(anna,job);
    const {job:interrupted} = await owner.worker(restarted);
    db.prepare('UPDATE canvas_runs SET expires=0 WHERE id=?').run(interrupted.id);
    assert.equal((await owner.worker(restarted)).job,null);
    assert.equal((await read(anna)).run.state,'expired');
    assert.equal((await read(anna)).status,'blocked');
    await canvas(anna,{workflow,task:second,action:'status',status:'open'});
    const queued = await canvas(anna,job);
    await canvas(anna,{workflow,task:second,action:'cancelRun',run:queued.id});
    assert.equal((await owner.worker(restarted)).job,null);
    assert.equal((await read(anna)).status,'open');
  } finally {
    child.kill(); await exit;
  }
});
