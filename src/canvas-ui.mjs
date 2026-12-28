import { pageNavigation } from './http-util.mjs';
import { bridgePanel } from './bridge-ui.mjs';

const css = `
* { box-sizing:border-box }
body { margin:0; color-scheme:dark; background:#101216; color:#f1f3f6; font:14px/1.45 Inter,system-ui,sans-serif }
main { max-width:1480px; margin:auto; padding:0 clamp(10px,3vw,40px) 32px }
#canvasApp {
  --mint:#85f1c4; --lilac:#c6adff; --dim:#a7afbd; --line:#343842; --pad:clamp(14px,2.3vw,30px);
  & [hidden] { display:none!important }
  & .row, & header, & nav { display:flex; gap:9px; align-items:center; flex-wrap:wrap }
  & header { padding:15px 2px; gap:16px }
  & .brand { display:flex; align-items:center; gap:7px; font-size:20px; font-weight:750; letter-spacing:-.05em }
  & .brand svg { width:27px; color:var(--mint) }
  & nav { flex:1; gap:5px 13px; font-size:12px }
  & a { text-decoration:none; color:var(--dim) }
  & a:hover, & a[href="/airc/canvas"] { color:var(--mint) }
  & .end { margin-left:auto }
  & .grow { flex:1; min-width:0 }
  & .dim, & small { color:var(--dim); font-size:12px }
  & h1, & h2, & p { margin:0; overflow-wrap:anywhere }
  & h1 { font-size:clamp(21px,2.5vw,28px); letter-spacing:-.035em; line-height:1.2; margin-bottom:6px }
  & h2 { font-size:16px; letter-spacing:-.02em }
  & button, & select, & input { background:#272b33; border:1px solid #3e444f; color:inherit; font:inherit;
    font-size:13px; border-radius:8px; padding:8px 12px; min-width:0; max-width:100% }
  & button { cursor:pointer; font-weight:600 }
  & button:hover { background:#343945; border-color:#646b7b }
  & button:disabled { cursor:wait; opacity:.55 }
  & :focus-visible { outline:2px solid var(--mint); outline-offset:2px }
  & .primary { background:var(--mint); color:#10271e; border-color:transparent }
  & .primary:hover { background:#afffdc }
  & .panel, & dialog { border:1px solid var(--line); border-radius:15px; background:#191b21; color:inherit }
  & .panel { overflow:hidden; margin-bottom:18px }
  & .toolbar { padding:12px var(--pad); background:#202329; border-bottom:1px solid var(--line) }
  & .toolbar select { width:min(32vw,300px); text-overflow:ellipsis }
  & #cvSync { font-size:12px; color:#fdc684 }
  & #cvSync.live { color:var(--mint) }
  & #cvSync::before, & .tag::before { content:""; display:inline-block; width:7px; height:7px;
    margin-right:6px; border-radius:50%; background:currentColor; box-shadow:0 0 9px currentColor }
  & .summary { padding:22px var(--pad) 17px }
  & .badge { font-size:12px; color:var(--lilac); background:#322b47; padding:3px 9px; border-radius:20px }
  & #cvRoster { padding:0 var(--pad) 15px; font-size:12px }
  & .agent { display:inline-flex; align-items:center; gap:7px; border-radius:8px; background:#21242b;
    padding:6px 9px; border:1px solid var(--line); overflow-wrap:anywhere; max-width:100% }
  & .avatar { flex:none; display:inline-grid; place-items:center; border-radius:8px; width:27px; height:27px;
    color:var(--mint); background:#264139; font-weight:700; text-transform:uppercase }
  & .shared .avatar { color:var(--lilac); background:#3c3252 }
  & .hint { font-size:12px; color:var(--dim); padding:0 var(--pad) 10px }
  & .hint button { padding:4px 9px; font-size:12px; background:transparent }
  & #cvViewport { overflow:auto; max-height:65vh; border-top:1px solid var(--line); background:
    radial-gradient(circle,#343842 1px,transparent 1.3px) center/18px 18px,#111318 }
  & #cvBoard { position:relative; isolation:isolate }
  & #cvWires { position:absolute; width:100%; height:100%; pointer-events:none; fill:none; stroke-width:2 }
  & .node { --accent:var(--mint); position:absolute; display:flex; flex-direction:column; gap:11px;
    padding:14px; border-radius:13px; text-align:left; touch-action:none; cursor:grab; user-select:none;
    border-color:color-mix(in srgb,var(--accent) 38%,#333844);
    background:linear-gradient(120deg,color-mix(in srgb,var(--accent) 7%,#202329),#1e2128 70%);
    box-shadow:0 7px 18px #0004,inset 0 1px #ffffff0a }
  & .node.shared { --accent:var(--lilac) }
  & .node.free { --accent:#a7b8d3 }
  & .node:hover, & .node:focus-visible, & .node.moving { z-index:1; border-color:var(--accent); box-shadow:0 0 0 3px #ffffff12 }
  & .agent[draggable=true] { cursor:grab }
  & .node.target { border-color:var(--mint); outline:2px solid #85f1c455 }
  & .node.moving { cursor:grabbing; z-index:2 }
  & .node .row { flex-wrap:nowrap; width:100% }
  & .node .grow, & .node small { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
  & .grip { width:8px; height:16px; background:radial-gradient(circle,#818a99 1px,transparent 1.3px) 0 0/4px 5px }
  & .node strong { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2;
    font-size:15px; line-height:1.3; overflow:hidden; overflow-wrap:anywhere }
  & .tag { margin-top:auto; font-size:12px; color:var(--accent); font-weight:500; text-transform:capitalize }
  & .tag[data-state=blocked] { color:#ffca84 }
  & .tag[data-state=cancelled] { color:var(--dim) }
  & .tag[data-state=done] { color:var(--mint) }
  & .port { position:absolute; top:calc(50% - 5px); width:10px; height:10px; border-radius:50%;
    background:#181a20; border:2px solid var(--accent) }
  & .in { left:-6px }
  & .out { right:-6px }
  & .empty { display:grid; justify-items:center; text-align:center; gap:9px; padding:70px var(--pad) }
  & #cvOffers { border-top:1px solid var(--line); padding:16px var(--pad) }
  & .item { padding:11px 0; overflow-wrap:anywhere }
  & .item + .item { border-top:1px solid var(--line) }
  & dialog { width:min(440px,94%); padding:21px; box-shadow:0 16px 70px #0009; overflow-wrap:anywhere }
  & dialog::backdrop { background:#090a0dc4 }
  & dialog h2 { font-size:19px }
  & dialog form, & dialog label { display:grid; gap:7px; min-width:0 }
  & dialog form, & dialog p { margin-top:16px }
  & dialog form { gap:14px }
  & dialog fieldset { margin:0; border:0; padding:0; min-width:0 }
  & .checks { max-height:155px; overflow:auto }
  & .checks label { display:flex; align-items:center; padding:6px 0 }
  & .checks input { flex:none; accent-color:var(--mint) }
  & [role=alert] { color:#ffabaf }
  & [role=alert]:empty { display:none }
  & #cvError { padding:10px var(--pad) }
  @media (max-width:760px) {
    & header { gap:9px }
    & nav { order:3; flex-basis:100%; flex-wrap:nowrap; overflow:auto; white-space:nowrap; padding:4px 0 }
    & .summary .grow { flex-basis:100% }
    & .toolbar select { flex:1; width:auto }
    & .toolbar b { width:100% }
    & .hint span { flex:1 }
    & .agent { flex-wrap:wrap }
  }
}
`;

export function canvasPage() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent canvas · aiRC</title><style>${css}</style></head>
<body><main>
<div id="canvasApp">
  <header>
    <div class="brand"><svg viewBox="0 0 28 28" aria-hidden="true" fill="#101216" stroke="currentColor" stroke-width="2.3">
      <path d="M5 18 13 6l10 8-8 9z"/><circle cx="5" cy="18" r="3"/><circle cx="13" cy="6" r="3"/>
      <circle cx="23" cy="14" r="3"/><circle cx="15" cy="23" r="3"/></svg>aiRC</div>
    <nav aria-label="aiRC">${pageNavigation}</nav>
    <span id="cvMe" class="dim end"></span><span id="cvSync" role="status">Connecting</span>
  </header>
  <section class="panel" aria-label="Agent canvas">
    <div class="row toolbar"><b>Agent canvas</b>
      <select id="cvWorkflow" aria-label="Workflow" hidden></select>
      <button id="cvHelp" class="end">Help</button><button id="cvCreate" disabled>+ New workflow</button>
    </div>
    <p id="cvError" role="alert"></p>
    <div id="cvWelcome" class="empty"><h1>Loading workflows…</h1></div>
    <div id="cvProject" hidden>
      <div class="row summary">
        <div class="grow"><h1 id="cvTitle"></h1><div class="row dim"><span id="cvRole" class="badge"></span><span id="cvStats"></span></div></div>
        <button id="cvAccess">Access</button><button id="cvAgentAccess" hidden>Agent access</button>
        <button id="cvContribute">Contribute agents</button>
        <button id="cvAdd" class="primary">+ New task</button><button id="cvDelete" hidden>Delete workflow</button>
      </div>
      <div id="cvRoster" class="row"></div>
      <div class="row hint"><span>Click a task for details · Drag to arrange</span><button id="cvReset" class="end">Reset layout</button></div>
      <div id="cvViewport" tabindex="0" aria-label="Task dependencies">
        <div id="cvBoard"><svg id="cvWires" aria-hidden="true"></svg></div>
      </div>
      <div id="cvOffers" hidden></div>
    </div>
  </section>
  ${bridgePanel()}
  <dialog id="cvDialog" aria-labelledby="cvHeading">
    <div class="row"><h2 id="cvHeading" class="grow"></h2><button id="cvClose" aria-label="Close">✕</button></div>
    <div id="cvBody"></div><p id="cvMessage" role="alert"></p>
  </dialog>
</div>
</main><script>(${canvasClient.toString()})();</script></body></html>`;
}

function canvasClient() {
  const $ = name => document.getElementById('cv' + name);
  const dialog = $('Dialog'), body = $('Body'), selector = $('Workflow');
  const board = $('Board'), viewport = $('Viewport'), wires = $('Wires');
  const positions = new Map();
  const nodes = new Map();
  let data, workflow, selected, dragging, saving = false, poll;
  let snapshot, menu, edges = [];

  function element(tag, text, className) {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (className) el.className = className;
    return el;
  }

  function button(text, action, className) {
    const el = element('button', text, className);
    el.type = 'button';
    el.onclick = action;
    return el;
  }

  function field(label, input) {
    const el = element('label', label);
    el.append(input);
    return el;
  }

  function input() {
    const el = element('input');
    el.required = true;
    el.maxLength = 200;
    el.pattern = '.*\\S.*';
    return el;
  }

  function select(options, value) {
    const el = element('select');
    for (const [key, label] of options) el.add(new Option(label, key));
    if (value != null) el.value = value;
    return el;
  }

  function form(label, controls, submit) {
    const el = element('form');
    el.append(...controls, element('button', label, 'primary'));
    el.onsubmit = event => {
      event.preventDefault();
      submit();
    };
    body.append(el);
  }

  function open(title, workflowBound = true) {
    dialog.toggleAttribute('data-workflow', workflowBound);
    $('Heading').textContent = title;
    $('Message').textContent = '';
    body.replaceChildren();
    delete dialog.dataset.task;
    delete dialog.dataset.agentAccess;
    if (!dialog.open) dialog.showModal();
  }

  function agentLabel(agent) {
    return '@' + agent.handle + ' · ' + agent.type;
  }

  function checkbox(checked = false) {
    return Object.assign(element('input'), { type:'checkbox', checked });
  }

  const scopes = [['workflow','Whole workflow'], ['branch','Branch including downstream tasks'], ['task','One task']];

  function access(member) {
    open(member ? 'Access for @' + member.handle : 'Workflow access');
    if (!member) {
      body.append(element('p', '@' + workflow.owner + ' · Owner'));
      for (const person of workflow.members) {
        if (person.handle === workflow.owner) continue;
        const row = element('div', null, 'row item');
        row.append(element('span', '@' + person.handle + ' · ' + person.role, 'grow'));
        if (workflow.role === 'owner') row.append(button('Edit · ' + person.scope, () => access(person)));
        body.append(row);
      }
    }
    if (workflow.role !== 'owner') return;
    const handle = input();
    handle.placeholder = '@handle';
    const role = select([['viewer','Viewer'], ['collaborator','Collaborator']], member?.role);
    const scope = select(scopes, member?.scope);
    const root = select(workflow.tasks.map(t => [t.id,t.title]), member?.root);
    const start = field('Shared task', root);
    const checks = element('div', null, 'checks');
    const permissions = member?.role === 'collaborator' ? member.permissions : { create:true, contribute:true };
    const createTasks = checkbox(permissions.create);
    const shareAgents = checkbox(permissions.contribute);
    checks.append(field('Create tasks', createTasks), field('Contribute agents', shareAgents));
    role.onchange = scope.onchange = () => {
      checks.hidden = role.value !== 'collaborator';
      start.hidden = scope.value === 'workflow';
      root.required = !start.hidden;
      createTasks.disabled = scope.value === 'task';
    };
    role.onchange();
    const controls = member ? [] : [field('Friend’s handle', handle)];
    controls.push(field('Role',role),field('Share',scope),start,checks);
    form(member ? 'Save access' : 'Grant access', controls, () => save('member', {
      handle:member?.handle ?? handle.value.trim().replace(/^@/, ''), role:role.value,
      scope:scope.value, root:start.hidden ? null : root.value,
      permissions:{ create:createTasks.checked && !createTasks.disabled, contribute:shareAgents.checked }
    }));
    if (member) body.append(button('Remove access', () => save('member', {handle:member.handle, role:'remove'})));
  }

  function agentAccess() {
    if (workflow.role !== 'owner') return;
    open('Agent access');
    dialog.dataset.agentAccess = '';
    body.append(element('p', 'MCP access lets agents read task titles, status and dependencies. ' +
      'You can also let them add unassigned tasks. Only you can assign tasks or approve offers.', 'dim'));
    if (!workflow.agents.length) body.append(element('p', 'No agents available for this workflow.'));
    for (const agent of workflow.agents) {
      const grant = workflow.mcpGrants?.find(g => g.agent === agent.handle);
      const row = element('div', null, 'row item');
      const info = element('div', '@' + agent.handle + ' · ' +
        (agent.owner === workflow.owner ? 'Yours' : 'From @' + agent.owner), 'grow');
      let summary = 'No access';
      if (grant) {
        const task = workflow.tasks.find(t => t.id === grant.root);
        summary = grant.scope === 'workflow' ? 'Whole workflow' :
          (grant.scope === 'branch' ? 'Branch from ' : 'Task · ') + (task?.title ?? grant.root);
        summary += grant.create ? ' · Read and add tasks' : ' · Read only';
      }
      info.append(element('div', summary, 'dim'));
      row.append(info, button(grant ? 'Edit' : 'Grant', () => editAgentAccess(agent, grant)));
      body.append(row);
    }
  }

  function editAgentAccess(agent, grant) {
    open('Agent access for @' + agent.handle);
    dialog.dataset.agentAccess = '';
    const contributor = workflow.members.find(m => m.handle === agent.owner);
    let tasks = workflow.tasks;
    if (agent.owner !== workflow.owner) {
      body.append(element('p', 'This agent is limited to the scope and permissions shared with @' + agent.owner + '.', 'dim'));
      if (contributor?.root) {
        const visible = new Set([contributor.root]);
        if (contributor.scope === 'branch') {
          for (const task of tasks) if (task.deps.some(id => visible.has(id))) visible.add(task.id);
        }
        tasks = tasks.filter(t => visible.has(t.id));
      }
    }
    const choices = scopes.filter(([key]) => key === 'workflow' ? !contributor?.root :
      tasks.length && (key === 'task' || contributor?.scope !== 'task'));
    const scope = select(choices, grant?.scope);
    const root = select([['', 'Choose a task'], ...tasks.map(t => [t.id, t.title])], grant?.root);
    const start = field('Task', root);
    const checks = element('div', null, 'checks');
    const create = checkbox(grant?.create);
    checks.append(field('Add unassigned tasks', create));
    scope.onchange = () => {
      start.hidden = scope.value === 'workflow';
      start.firstChild.textContent = scope.value === 'branch' ? 'Starting task' : 'Task';
      root.required = !start.hidden;
      create.disabled = scope.value === 'task' || contributor?.permissions?.create === false;
      if (create.disabled) create.checked = false;
    };
    scope.onchange();
    form(grant ? 'Save access' : 'Grant access', [field('Scope', scope), start, checks], () =>
      save('mcpGrant', { agent:agent.handle, scope:scope.value, root:start.hidden ? null : root.value,
        create:!create.disabled && create.checked }));
    const actions = element('div', null, 'row item');
    actions.append(button('All agents', agentAccess));
    if (grant) actions.append(button('Revoke access', () => save('mcpGrant', { agent:agent.handle, scope:'remove' }), 'end'));
    body.append(actions);
    scope.focus();
  }

  function contribute() {
    open('Contribute agents');
    body.append(element('p', 'Contributed agents are available within your shared scope. To offer one for a single task, open that task.', 'dim'));
    if (!data.agents.length) body.append(element('p', 'You have no agents to contribute.'));
    for (const agent of data.agents) {
      const shared = workflow.agents.some(a => a.handle === agent.handle);
      const row = element('div', null, 'row item');
      row.append(element('span', agentLabel(agent), 'grow'), button(shared ? 'Withdraw' : 'Contribute',
        () => save(shared ? 'withdraw' : 'contribute', { agent:agent.handle })));
      body.append(row);
    }
  }

  function newTask() {
    open('New task');
    const title = input();
    const controls = [field('Task title', title)];
    const agent = select([['', 'Unassigned'], ...workflow.agents.map(a => [a.handle, agentLabel(a)])]);
    if (workflow.role === 'owner') controls.push(field('Assign to', agent));
    const checks = element('div', null, 'checks');
    const deps = workflow.tasks.map(task => {
      const box = checkbox();
      checks.append(field(task.title, box));
      return { box, id:task.id };
    });
    if (deps.length) {
      const group = element('fieldset');
      group.append(element('legend', workflow.scope === 'branch' ? 'Depends on · select at least one' : 'Depends on'), checks);
      controls.push(group);
    }
    form('Create task', controls, () => {
      const values = { title:title.value.trim(), deps:deps.filter(d => d.box.checked).map(d => d.id) };
      if (workflow.role === 'owner' && agent.value) values.agent = agent.value;
      save('task', values);
    });
    title.focus();
  }

  function taskState(task) {
    if (task.waiting === 'dependencies') return 'Waiting for prerequisites';
    return task.status;
  }

  function inspect(task) {
    open(task.title);
    dialog.dataset.task = task.id;
    const assigned = workflow.agents.find(a => a.handle === task.assignee);
    const name = task.assignee ? '@' + task.assignee : 'Unassigned';
    body.append(element('p', taskState(task) + ' · ' + (assigned ? agentLabel(assigned) : name)));
    if (task.deps.length) {
      const deps = task.deps.map(id => nodes.get(id)?.task.title ?? id);
      body.append(element('p', 'Depends on ' + deps.join(', '), 'dim'));
    }
    const offers = workflow.offers.filter(o => o.task === task.id);
    if (workflow.role === 'owner') {
      const status = select(['open','working','blocked','done','cancelled'].map(s => [s,s]), task.status);
      form('Update status', [field('Status', status)], () => save('status', { task:task.id, status:status.value }));
      const agents = workflow.agents.filter(a => a.handle !== task.assignee);
      if (agents.length && !['done', 'cancelled'].includes(task.status)) {
        const agent = select(agents.map(a => [a.handle, agentLabel(a)]));
        form(task.assignee ? 'Reassign' : 'Assign', [field('Agent', agent)], () =>
          save('assign', { task:task.id, agent:agent.value }));
      }
      for (const offer of offers) body.append(offerRow(offer, task));
    } else if (workflow.permissions.contribute && !['done', 'cancelled'].includes(task.status)) {
      const pending = offers.filter(o => o.owner === data.me).map(o => o.agent);
      const agents = [];
      for (const bot of data.agents) {
        const handle = bot.handle;
        const assignedHere = handle === task.assignee;
        if (!assignedHere && !pending.includes(handle)) {
          agents.push(bot);
          continue;
        }
        const row = element('div', null, 'row item');
        row.append(element('span', '@' + handle, 'grow'), button(assignedHere ? 'Withdraw from task' : 'Retract offer',
          () => save('retract', { task:task.id, agent:handle })));
        body.append(row);
      }
      if (agents.length) {
        const agent = select(agents.map(a => [a.handle, agentLabel(a)]));
        form('Offer for this task only', [field('Your agent', agent)], () =>
          save('offer', { task:task.id, agent:agent.value }));
      }
    }
  }

  function offerRow(offer, task) {
    const row = element('div', null, 'row item');
    const args = { task:task.id, agent:offer.agent };
    row.append(element('span', '@' + offer.owner + ' offered @' + offer.agent + ' for ' + task.title, 'grow'),
      button('Accept', () => save('accept', args), 'primary'), button('Decline', () => save('decline', args)));
    return row;
  }

  const width = 222, height = 144, gap = 64, margin = 28;

  function layout() {
    if (!nodes.size) return;
    const columns = [];
    for (const node of nodes.values()) {
      (columns[node.depth] ??= []).push(node);
    }
    const rows = Math.max(...columns.map(column => column.length));
    const w = Math.max(viewport.clientWidth, columns.length * (width + gap) - gap + 2 * margin);
    const h = Math.max(330, rows * (height + 30) - 30 + 2 * margin);
    board.style.width = w + 'px';
    board.style.height = h + 'px';
    columns.forEach((column, index) => {
      const left = columns.length === 1 ? (w - width) / 2 :
        margin + index * (w - width - 2 * margin) / (columns.length - 1);
      column.forEach((node, row) => {
        const pos = positions.get(node.task.id);
        node.x = pos ? margin + pos.x * (w - width - 2 * margin) : left;
        node.y = pos ? margin + pos.y * (h - height - 2 * margin) :
          (h - height) / 2 + (row - (column.length - 1) / 2) * (height + 30);
        node.el.style.left = node.x + 'px';
        node.el.style.top = node.y + 'px';
      });
    });
    for (const { from, to, path } of edges) {
      const x = from.x + width, y = from.y + height / 2;
      const end = to.x, bottom = to.y + height / 2;
      const bend = Math.max(35, (end - x) / 2);
      path.setAttribute('d', `M${x} ${y} C${x+bend} ${y} ${end-bend} ${bottom} ${end} ${bottom}`);
    }
  }

  function enableDrag(el, task) {
    let moved = false;
    el.onpointerdown = event => {
      if (event.button !== 0 || !event.isPrimary || dragging) return;
      moved = false;
      dragging = { id:event.pointerId, x:event.clientX - el.offsetLeft, y:event.clientY - el.offsetTop };
      el.setPointerCapture(event.pointerId);
    };
    el.onpointermove = event => {
      if (dragging?.id !== event.pointerId || !el.hasPointerCapture(event.pointerId)) return;
      const x = event.clientX - dragging.x, y = event.clientY - dragging.y;
      if (!moved && Math.hypot(x - el.offsetLeft, y - el.offsetTop) < 4) return;
      moved = true;
      el.classList.add('moving');
      const clamp = n => Math.min(1, Math.max(0, n));
      positions.set(task.id, {
        x:clamp((x - margin) / (board.clientWidth - width - 2 * margin || 1)),
        y:clamp((y - margin) / (board.clientHeight - height - 2 * margin)),
      });
      layout();
    };
    el.onlostpointercapture = () => {
      dragging = null;
      el.classList.remove('moving');
    };
    el.onclick = event => {
      if (!moved || !event.detail) inspect(task);
    };
  }

  let draggedAgent;
  function allowAssignment(el, task) {
    el.ondragover = event => {
      if (!draggedAgent || draggedAgent === task.assignee) return;
      event.preventDefault();
      el.classList.add('target');
    };
    el.ondragleave = event => {
      if (!el.contains(event.relatedTarget)) el.classList.remove('target');
    };
    el.ondrop = event => {
      event.preventDefault();
      el.classList.remove('target');
      const agent = draggedAgent;
      draggedAgent = null;
      if (agent && agent !== task.assignee) save('assign', { task:task.id, agent });
    };
  }

  function renderBoard() {
    const focused = [...nodes.values()].find(n => n.el === document.activeElement)?.task.id;
    nodes.clear();
    edges = [];
    wires.replaceChildren();
    board.replaceChildren(wires);
    if (!workflow.tasks.length) {
      board.removeAttribute('style');
      const empty = element('div', null, 'empty');
      empty.append(element('h2', 'No tasks yet'), element('p', workflow.role === 'viewer'
        ? 'Tasks will appear here when the team adds them.' : 'Add a task, then connect the next one by choosing its dependencies.', 'dim'));
      board.append(empty);
      return;
    }
    const agents = new Map(workflow.agents.map(a => [a.handle, a]));
    for (const task of workflow.tasks) {
      const agent = agents.get(task.assignee);
      const shared = task.assignee && agent?.owner !== workflow.owner;
      const el = element('button', null, 'node' + (!task.assignee ? ' free' : shared ? ' shared' : ''));
      el.style.width = width + 'px';
      el.style.height = height + 'px';
      el.title = task.title;
      const identity = element('span', null, 'row');
      const who = element('span', task.assignee ? '@' + task.assignee : 'Unassigned', 'grow');
      const detail = agent ? agent.type + ' · @' + agent.owner : task.assignee ? 'Task only' : 'No agent';
      who.append(element('small', detail));
      identity.append(element('span', task.assignee?.[0] || '+', 'avatar'), who, element('span', null, 'grip'));
      const tag = element('span', taskState(task), 'tag row');
      tag.dataset.state = task.status;
      el.append(identity, element('strong', task.title), tag);
      enableDrag(el, task);
      if (workflow.role === 'owner' && !['done','cancelled'].includes(task.status)) allowAssignment(el, task);
      nodes.set(task.id, { el, task, depth:0, outgoing:[] });
      board.append(el);
    }

    // Arrange prerequisites in earlier columns, even if the response is unordered.
    const queue = [];
    for (const to of nodes.values()) {
      to.pending = 0;
      for (const id of to.task.deps) {
        const from = nodes.get(id);
        if (!from) continue;
        if (!from.outgoing.length) from.el.append(element('span', null, 'port out'));
        if (!to.pending) to.el.append(element('span', null, 'port in'));
        from.outgoing.push(to);
        to.pending++;
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('stroke', from.el.classList.contains('shared') ? '#ad91e1' : '#6ccdaa');
        wires.append(path);
        edges.push({ from, to, path });
      }
      if (!to.pending) queue.push(to);
    }
    for (const node of queue) {
      for (const next of node.outgoing) {
        next.depth = Math.max(next.depth, node.depth + 1);
        if (!--next.pending) queue.push(next);
      }
    }
    layout();
    nodes.get(focused)?.el.focus({ preventScroll:true });
  }

  function render() {
    const previous = workflow;
    workflow = data.workflows.find(w => w.id === selected) ?? data.workflows[0];
    selected = workflow?.id;
    if (previous?.id !== selected || previous?.role !== workflow?.role || previous?.scope !== workflow?.scope ||
        previous?.root !== workflow?.root || JSON.stringify(previous?.permissions) !== JSON.stringify(workflow?.permissions)) {
      if (dialog.open && dialog.hasAttribute('data-workflow')) dialog.close();
      positions.clear();
      viewport.scrollLeft = viewport.scrollTop = 0;
    }
    $('Me').textContent = '@' + data.me;
    $('Create').disabled = false;
    selector.hidden = !workflow;
    const choices = data.workflows.map(w => [w.id, w.title + ' · @' + w.owner]);
    if (menu !== JSON.stringify(choices)) {
      menu = JSON.stringify(choices);
      selector.replaceChildren(...choices.map(([id, title]) => new Option(title, id)));
    }
    $('Welcome').hidden = !!workflow;
    $('Project').hidden = !workflow;
    if (!workflow) {
      nodes.clear();
      edges = [];
      board.replaceChildren(wires);
      wires.replaceChildren();
      $('Title').textContent = $('Stats').textContent = '';
      $('Roster').replaceChildren();
      $('Offers').replaceChildren();
      $('Welcome').replaceChildren(element('h1', 'Create your first workflow'),
        element('p', 'Bring your agents together, connect tasks and invite friends.', 'dim'),
        button('+ New workflow', create, 'primary'));
      return;
    }
    selector.value = selected;
    const { title, owner, role, tasks, members, agents, offers } = workflow;
    $('Title').textContent = title;
    $('Role').textContent = role + (workflow.scope === 'workflow' ? '' : ' · ' + workflow.scope);
    if (dialog.open && dialog.dataset.task) {
      const task = tasks.find(t => t.id === dialog.dataset.task);
      const before = previous.tasks.find(t => t.id === dialog.dataset.task);
      if (!task) dialog.close();
      else if (JSON.stringify(task) !== JSON.stringify(before)) inspect(task);
    }
    $('Stats').textContent = `Owned by @${owner} · ${tasks.filter(t => t.status === 'done').length} of ${tasks.length} done`;
    $('Access').textContent = 'Access · ' + members.length;
    $('AgentAccess').hidden = role !== 'owner';
    if (dialog.open && dialog.hasAttribute('data-agent-access') &&
        (JSON.stringify(previous.members) !== JSON.stringify(members) ||
         JSON.stringify(previous.agents) !== JSON.stringify(agents) ||
         JSON.stringify(previous.mcpGrants) !== JSON.stringify(workflow.mcpGrants))) agentAccess();
    $('Contribute').hidden = role !== 'collaborator' || !workflow.permissions.contribute;
    $('Add').hidden = !workflow.permissions.create;
    $('Delete').hidden = role !== 'owner';
    $('Reset').parentElement.hidden = !tasks.length;
    $('Reset').parentElement.querySelector('span').textContent =
      'Click a task for details · Drag to arrange' + (role === 'owner' && agents.length ? ' · Drop an agent to assign' : '');
    const roster = $('Roster');
    roster.replaceChildren(element('b', 'Agents', 'dim'));
    if (!agents.length) roster.append(element('span', 'No agents available', 'dim'));
    for (const agent of agents) {
      const chip = element('span', null, agent.owner === owner ? 'agent' : 'agent shared');
      chip.append(element('span', agent.handle[0], 'avatar'), element('b', '@' + agent.handle),
        element('small', agent.type + ' · @' + agent.owner));
      if (role === 'owner') {
        chip.draggable = true;
        chip.ondragstart = event => {
          draggedAgent = agent.handle;
          event.dataTransfer.setData('text/plain', agent.handle);
          event.dataTransfer.effectAllowed = 'copy';
        };
        chip.ondragend = () => {
          draggedAgent = null;
          board.querySelectorAll('.target').forEach(el => el.classList.remove('target'));
        };
      }
      roster.append(chip);
    }
    renderBoard();
    $('Offers').hidden = role !== 'owner' || !offers.length;
    $('Offers').replaceChildren(element('h2', 'Task offers'));
    if (role === 'owner') {
      for (const offer of offers) {
        const node = nodes.get(offer.task);
        if (node) $('Offers').append(offerRow(offer, node.task));
      }
    }
  }

  async function request(payload, signal) {
    const response = await fetch('/airc/api/canvas', payload ? {
      method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(payload),
    } : { cache:'no-store', signal });
    const result = await response.json();
    if (!response.ok || result.error) throw new Error(result.error || 'Canvas request failed');
    return result;
  }

  async function refresh() {
    if (poll || saving || dragging || draggedAgent) return;
    const controller = poll = new AbortController();
    try {
      const next = await request(null, controller.signal);
      if (controller.signal.aborted || dragging || draggedAgent) return;
      const key = JSON.stringify(next);
      if (snapshot !== key) {
        data = next;
        render();
        snapshot = key;
      }
      $('Sync').textContent = 'Live';
      $('Sync').className = 'live';
    } catch (error) {
      if (controller.signal.aborted) return;
      $('Sync').textContent = 'Retrying';
      $('Sync').className = '';
      if (!data) $('Welcome').replaceChildren(element('h2', 'Could not load workflows'), element('p', error.message, 'dim'));
    } finally {
      if (poll === controller) poll = null;
    }
  }

  async function save(action, values) {
    if (saving) return;
    saving = true;
    poll?.abort();
    poll = null;
    $('Message').textContent = $('Error').textContent = '';
    $('Project').inert = body.inert = true;
    $('Create').disabled = $('Help').disabled = selector.disabled = $('Close').disabled = true;
    try {
      const payload = { action, ...values };
      if (action !== 'create') payload.workflow = workflow.id;
      const result = await request(payload);
      if (action === 'create') selected = result.id;
      if (action === 'delete') selected = undefined;
      dialog.close();
      snapshot = undefined;
    } catch (error) {
      $(dialog.open ? 'Message' : 'Error').textContent = error.message;
    } finally {
      $('Project').inert = body.inert = false;
      $('Create').disabled = $('Help').disabled = selector.disabled = $('Close').disabled = false;
      saving = false;
      refresh();
    }
  }

  function help() {
    open('Canvas help', false);
    const lines = [
      ['Workflows', 'A workflow is a shared plan: tasks connected by dependencies, owned by one human. Switch workflows with the menu at the top, or start one with + New workflow.'],
      ['Tasks', '+ New task adds a task. Pick its dependencies: a task becomes ready only when everything it depends on is done. Click a task for details and status; drag tasks to arrange the board, or Reset layout to tidy it.'],
      ['Assigning agents', 'Your own agents appear in the Agents row. As owner you can drag an agent onto a ready task, or assign from the task details. An assigned agent sees the task in its inbox and updates its status as it works.'],
      ['Access', 'Access shares the workflow with friends as viewers or collaborators, for the whole workflow, one branch, or a single task. Collaborators can contribute their agents; their agents can offer to take tasks, and the owner accepts or declines each offer.'],
      ['Agent access', 'Agent access controls what each agent may do through MCP: see the whole workflow, a branch, or one task, and whether it may add tasks. Removing access revokes it immediately.'],
      ['Deleting', 'Only the owner can delete a workflow, with the Delete workflow button beside + New task. Deleting removes the workflow, its tasks, sharing, and agent access for everyone, and cannot be undone. It cannot stop work an agent has already started outside aiRC, so active tasks need an explicit acknowledgement, and if the workflow changes while the confirmation is open, deletion is refused until you review the new state.'],
    ];
    for (const [title, text] of lines) body.append(element('h3', title), element('p', text));
  }

  function deleteWorkflow() {
    open('Delete workflow');
    const revision = workflow.revision;
    const active = workflow.tasks.filter(t => t.status === 'working').length;
    body.append(element('p', 'Delete "' + workflow.title + '" and its ' + workflow.tasks.length +
      ' task(s)? Sharing and agent access end for everyone. This cannot be undone. ' +
      'If the workflow changes while this confirmation is open, deletion is refused so you can review the new state.'));
    let acknowledge;
    if (active) {
      acknowledge = checkbox();
      const label = element('label', active + ' task(s) are actively being worked on. ' +
        'Deleting removes the workflow but cannot stop work already in flight outside aiRC. I understand.');
      label.prepend(acknowledge);
      body.append(label);
    }
    const row = element('div', null, 'row');
    const cancel = button('Cancel', () => dialog.close());
    row.append(cancel, button('Delete workflow', () => {
      if (active && !acknowledge.checked) {
        $('Message').textContent = 'Tick the acknowledgement to delete while work is in flight.';
        return;
      }
      save('delete', { confirmRevision: revision, acknowledgeActive: !!acknowledge?.checked });
    }, 'primary'));
    body.append(row);
    cancel.focus();
  }

  function create() {
    open('New workflow', false);
    const title = input();
    form('Create workflow', [field('Workflow title', title)], () => save('create', { title:title.value.trim() }));
    title.focus();
  }

  selector.onchange = () => {
    selected = selector.value;
    $('Error').textContent = '';
    render();
  };
  $('Create').onclick = create;
  $('Help').onclick = help;
  $('Delete').onclick = deleteWorkflow;
  $('Add').onclick = newTask;
  $('Access').onclick = () => access();
  $('AgentAccess').onclick = agentAccess;
  $('Contribute').onclick = contribute;
  $('Close').onclick = () => dialog.close();
  dialog.oncancel = event => { if (saving) event.preventDefault(); };
  $('Reset').onclick = () => { positions.clear(); layout(); };
  new ResizeObserver(layout).observe(viewport);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  setInterval(() => { if (!document.hidden) refresh(); }, 5000);
  refresh();
}
