// Private reports live outside the selected workflow.
export function bridgePanel() {
  return `<style>
#bridges {
  overflow-wrap:anywhere; scroll-margin-top:16px; overflow:hidden;
  & .toolbar { margin:0; padding:14px var(--pad); border-bottom:1px solid var(--line) }
  & .toolbar p { margin-top:4px; color:var(--dim); font-size:13px }
  & article, & #brHosts > p, & #brError:not(:empty) { padding:18px var(--pad) }
  & article + article { border-top:1px solid var(--line) }
  & h3 { font-size:16px; margin:0 }
  & h4 { color:var(--dim); font-size:13px; margin:0 0 6px }
  & .br-online { color:var(--ok); font-weight:400; font-size:13px }
  & .br-warning { color:var(--warn) }
  & button.br-warning { color:var(--bad) }
  & .br-meta { margin-top:6px; gap:4px 18px; font-variant-numeric:tabular-nums }
  & .br-reports { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr));
    gap:18px var(--pad); margin-top:18px }
  & .br-list { max-height:300px; overflow:auto }
  & .br-line { padding:9px 0; border-top:1px solid var(--line); font-size:13px }
  & .br-line code { color:var(--dim); font-size:12px }
  & .br-state { text-transform:capitalize }
  & .br-state[data-state=working] { color:var(--info) }
  & .br-state[data-state=blocked] { color:var(--warn) }
  & meter { display:block; margin:5px 0 2px; width:100%; height:12px; accent-color:var(--info) }
  & meter::-webkit-meter-bar { height:6px; border:0; border-radius:3px; background:rgba(255,255,255,.1) }
  & meter::-webkit-meter-optimum-value { background:var(--info); border-radius:3px }
  & #brToken { display:block; background:var(--well); padding:12px; margin:14px 0; border-radius:8px;
    user-select:all; color:var(--warn) }
  & dialog p { color:var(--dim); font-size:13px }
  @media (max-width:600px) {
    & .toolbar .grow { flex-basis:100% }
    & .br-actions { margin-left:0; flex-basis:100% }
  }
}
</style>
<section id="bridges" class="panel" aria-labelledby="brTitle">
  <div class="row toolbar">
    <div class="grow">
      <div class="row"><h2 id="brTitle">My machines</h2><span class="badge">Private</span></div>
      <p>Codex and Claude Code activity and subscription limits are visible only to you. The bridge sends reports only.</p>
    </div>
    <button id="brConnect">Connect a machine</button>
  </div>
  <p id="brError" role="alert"></p>
  <div id="brHosts"><p class="dim">Loading machines…</p></div>
  <dialog id="brDialog" aria-labelledby="brHeading">
    <h2 id="brHeading">Connect a machine</h2>
    <form id="brPair">
      <label>Machine name<input id="brName" required maxlength="48" autocomplete="off"></label>
      <span class="dim">The report token lasts 90 days. You can rotate or revoke it here.</span>
      <div class="row"><button id="brCancel" type="button">Cancel</button>
        <button type="submit" class="primary end">Create report token</button></div>
    </form>
    <div id="brOnce" hidden>
      <p>Save this token now. Once you hide it, you’ll need to rotate it to get a new one.</p>
      <code id="brToken" tabindex="0"></code>
    </div>
    <p>On the machine, set <code>AIRC_URL</code> to <code id="brUrl"></code> and store the token privately in <code>AIRC_BRIDGE_TOKEN</code>.</p>
    <p>From the aiRC checkout, run <code>node scripts/airc-bridge.mjs</code>. Restart it after rotating the token. See the README for session and subscription setup.</p>
    <p id="brMessage" role="alert"></p>
    <div id="brDismiss" class="row" hidden><button class="end" id="brHide">Hide token</button></div>
  </dialog>
</section>
<script>(${bridgeClient.toString()})();</script>`;
}

function bridgeClient() {
  const $ = name => document.getElementById('br' + name);
  const hosts = $('Hosts'), dialog = $('Dialog'), form = $('Pair');
  const endpoint = '/airc/api/bridge';
  const date = new Intl.DateTimeFormat(undefined, { dateStyle:'medium', timeStyle:'short' });
  const provider = key => key === 'codex' ? 'Codex' : 'Claude Code';
  let poll, saving, snapshot, tokenHost;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function sessionRow(session) {
    const row = element('div', null, 'row br-line');
    const state = element('span', session.state, 'br-state end');
    state.dataset.state = session.state;
    row.append(element('b', provider(session.provider)), element('span', session.model || 'Model unknown'),
      element('code', session.id.slice(0, 10)), state);
    return row;
  }

  function windowRow(usage) {
    const row = element('div', null, 'br-line');
    const title = element('div', null, 'row');
    const duration = usage.minutes === 10080 ? 'Weekly' : usage.minutes % 60
      ? usage.minutes + ' min' : usage.minutes / 60 + ' h';
    const label = provider(usage.provider) + ' · ' + duration;
    const meter = element('meter');
    meter.max = 100;
    meter.value = usage.remaining;
    meter.setAttribute('aria-label', label + ' remaining');
    title.append(element('b', label), element('span', Number(usage.remaining.toFixed(1)) + '% left', 'end'));
    row.append(title, meter, element('small', 'Resets ' + date.format(usage.resetAt)));
    return row;
  }

  function reportList(title, rows, empty) {
    const section = element('div');
    const list = element('div', null, 'br-list');
    if (rows.length) list.append(...rows);
    else list.append(element('p', empty, 'dim'));
    section.append(element('h4', title), list);
    return section;
  }

  function hostView(host) {
    const card = element('article');
    const title = element('div', null, 'row');
    const actions = element('div', null, 'row end br-actions');
    const rotate = element('button', 'Rotate token');
    const revoke = element('button', 'Revoke', 'br-warning');
    rotate.onclick = () => {
      if (confirm('Rotate the report token for ' + host.label + '? The current token will stop working immediately.'))
        save({ action:'rotate', host:host.id }, host.label);
    };
    revoke.onclick = () => {
      if (confirm('Revoke access for ' + host.label + '? To send reports again, you’ll need to reconnect this machine.'))
        save({ action:'revoke', host:host.id });
    };
    actions.append(rotate, revoke);
    title.append(element('h3', host.label), element('b', host.online ? 'Connected' : 'Offline',
      host.online ? 'br-online' : 'dim'), actions);
    const meta = element('div', null, 'row dim br-meta');
    meta.append(element('span', host.lastUsedAt == null ? 'No reports yet' : 'Last report ' + date.format(host.lastUsedAt)),
      element('span', (host.expired ? 'Token expired ' : 'Token expires ') + date.format(host.expiresAt), host.expired ? 'br-warning' : ''));
    card.append(title, meta);
    if (host.online) {
      const reports = element('div', null, 'br-reports');
      reports.append(reportList('Sessions', host.sessions.map(sessionRow), 'No sessions reported.'),
        reportList('Subscription windows', host.windows.map(windowRow), 'No current subscription data.'));
      card.append(reports);
    }
    return card;
  }

  function showDialog(label, token) {
    $('Heading').textContent = token ? 'Report token for ' + label : 'Connect a machine';
    $('Message').textContent = '';
    form.hidden = !!token;
    $('Once').hidden = $('Dismiss').hidden = !token;
    $('Token').textContent = token || '';
    if (!dialog.open) dialog.showModal();
    $(token ? 'Token' : 'Name').focus();
  }

  function hideDialog() {
    tokenHost = null;
    $('Token').textContent = '';
    $('Heading').textContent = 'Connect a machine';
    dialog.close();
  }

  async function refresh() {
    if (poll || saving) return;
    const controller = poll = new AbortController();
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
      const response = await fetch(endpoint, { cache:'no-store', signal });
      if (controller.signal.aborted) return;
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) hideDialog();
        throw new Error();
      }
      const data = await response.json();
      if (controller.signal.aborted) return;
      if (tokenHost && !data.hosts.some(host => host.id === tokenHost)) hideDialog();
      for (const host of data.hosts) host.expired = host.expiresAt <= Date.now();
      const key = JSON.stringify(data.hosts);
      if (key !== snapshot) {
        hosts.replaceChildren(...data.hosts.map(hostView));
        if (!data.hosts.length) hosts.append(element('p', 'No machines connected yet.', 'dim'));
        snapshot = key;
      }
    } catch {
      if (controller.signal.aborted) return;
      snapshot = undefined;
      hosts.replaceChildren(element('p', 'Could not load machines. Retrying…', 'br-warning'));
    } finally {
      if (poll === controller) poll = null;
    }
  }

  async function save(body, label) {
    if (saving) return;
    const controller = saving = new AbortController();
    poll?.abort();
    poll = null;
    $('Error').textContent = $('Message').textContent = '';
    $('Connect').disabled = form.inert = hosts.inert = true;
    try {
      const response = await fetch(endpoint, {
        method:'POST', headers:{ 'Content-Type':'application/json' },
        body:JSON.stringify(body), signal:AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      });
      const result = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) throw new Error(result.error || 'Could not update this machine.');
      if (result.token) {
        tokenHost = result.host;
        form.reset();
        showDialog(label, result.token);
      }
    } catch (error) {
      if (!controller.signal.aborted) $(dialog.open ? 'Message' : 'Error').textContent = error.message;
    } finally {
      $('Connect').disabled = form.inert = hosts.inert = false;
      saving = null;
      if (!controller.signal.aborted) refresh();
    }
  }

  $('Url').textContent = location.origin + '/airc';
  $('Connect').onclick = () => showDialog();
  $('Cancel').onclick = $('Hide').onclick = hideDialog;
  dialog.oncancel = event => {
    event.preventDefault();
    if (!saving) hideDialog();
  };
  form.onsubmit = event => {
    event.preventDefault();
    const label = $('Name').value.trim();
    save({ action:'pair', label }, label);
  };
  window.addEventListener('pagehide', () => {
    poll?.abort();
    saving?.abort();
    hideDialog();
    hosts.replaceChildren();
    snapshot = undefined;
  });
  window.addEventListener('pageshow', event => { if (event.persisted) refresh(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  setInterval(() => { if (!document.hidden) refresh(); }, 15000);
  refresh();
}
