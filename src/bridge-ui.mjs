// Render only the signed-in human's machines. No credential goes into local storage.
export function bridgePanel() {
  return `<style>
  #bridges {margin:18px auto;padding:16px;display:block;background:#191b21;color:#e9eaf1;border:1px solid #353943;border-radius:14px;font:13px/1.5 system-ui}
  #bridges h2 {margin:0;font-size:17px}
  #bridges p {margin:6px 0 12px;color:#b2b9c8}
  #bridges .br-row {display:flex;gap:10px;align-items:center;flex-wrap:wrap}
  #bridges .br-host {border-top:1px solid #393d49;padding:12px 0}
  #bridges strong {color:#93ebd0}
  #bridges input,#bridges select,#bridges button {font:inherit;background:#252932;color:inherit;border:1px solid #414756;padding:6px 9px;border-radius:7px;max-width:100%;width:auto}
  #bridges button {cursor:pointer}
  #bridges button:hover {border-color:#93ebd0}
  #bridges label {display:grid;gap:4px;color:#bbc4d1}
  #bridges form {margin:10px 0}
  #bridges meter {accent-color:#93ebd0;width:120px}
  #bridges .br-secret {overflow-wrap:anywhere;color:#ffd093;user-select:all}
  #bridges [role=alert] {color:#ffb2a8}
  #bridges [hidden] {display:none}
  </style>
  <div id="bridges">
    <h2>My machines</h2>
    <p>Only you can see sessions and subscription percentages. Workflows show each linked agent’s availability.</p>
    <div id="br-hosts"></div>
    <details id="br-pair">
      <summary>Connect a machine</summary>
      <form class="br-row"><input name="label" placeholder="Machine name" aria-label="Machine name" maxlength="48" required><label>Allow local execution<input name="execution" type="checkbox"></label><button>Create report token</button></form>
      <p>Execution lets this server send work to your signed-in CLI. Use an isolated, trusted project. To discover sessions, install the optional hooks as described in the README.</p>
      <div id="br-once" hidden>
        <p>Save this token now. Set AIRC_BRIDGE_TOKEN privately and AIRC_URL to <b id="br-url"></b> on that machine. Run <code>node scripts/airc-bridge.mjs</code> from the aiRC checkout.</p>
        <p id="br-execute" hidden>Set AIRC_RUN_DIR to an absolute project path and AIRC_RUN_PROVIDERS to codex, claude or both separated by a comma. Add <code>--execute</code> to the command above. Edits require AIRC_ALLOW_WRITES=1.</p>
        <code class="br-secret"></code> <button type="button">Hide token</button>
      </div>
    </details>
    <details id="br-settings">
      <summary>Subscription reserves</summary>
      <p>Link a registered agent to a machine and provider. New canvas assignments wait when a reported window reaches its reserve or data goes stale. They resume on fresh capacity. Already delivered tasks stay assigned.</p>
      <div id="br-rules"></div>
    </details>
    <div role="alert"></div>
  </div>
  <script>(${bridgeClient.toString()})();</script>`;
}

function bridgeClient() {
  const root = document.getElementById('bridges');
  const find = selector => root.querySelector(selector);
  const endpoint = '/airc/api/bridge';
  const el = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };
  const provider = name => name === 'codex' ? 'Codex' : 'Claude Code';
  let lastHosts, lastRules, generation = 0, writing = false;

  function hostView(host) {
    const card = el('div', null, 'br-host');
    const title = el('div', null, 'br-row');
    const revoke = el('button', 'Revoke');
    revoke.onclick = () => {
      if (confirm('Disconnect ' + host.label + '? Linked agents will wait until you change their reserve settings.'))
        update({ action: 'revoke', host: host.id });
    };
    title.append(el('b', host.label + (host.execution ? ' · Execution enabled' : ' · Reports only')), el('strong', host.online ? 'Reporting' : 'No recent report'), revoke);
    card.append(title);
    if (host.runner) {
      const models = host.runner.models.map(m => provider(m.provider) + ' · ' + m.model);
      card.append(el('p', ['Runner connected', ...models, host.runner.write ? 'Edits available' : 'Read only',
        'Slots · ' + host.runner.slots].join(' · ')));
    } else if (host.execution) card.append(el('p','Runner offline'));
    if (!host.online) return card;
    for (const w of host.windows) {
      const row = el('div', null, 'br-row');
      const duration = w.minutes === 10080 ? 'Weekly' : w.minutes % 60 ? w.minutes + ' min' : w.minutes / 60 + ' h';
      const label = provider(w.provider) + ' · ' + duration;
      const meter = el('meter');
      meter.max = 100;
      meter.value = w.remaining;
      meter.setAttribute('aria-label', label + ' remaining');
      row.append(el('span', label), meter, el('b', Number(w.remaining.toFixed(1)) + '% left'), el('span', 'Resets ' + new Date(w.resetAt).toLocaleString()));
      card.append(row);
    }
    if (!host.windows.length) card.append(el('p', 'No current subscription data.'));
    for (const session of host.sessions)
      card.append(el('div', [provider(session.provider), session.model || 'Model unknown', session.state, session.id.slice(0, 10)].join(' · ')));
    if (!host.sessions.length) card.append(el('p', 'No sessions reported.'));
    return card;
  }

  function ruleView(bot, hosts, runner) {
    const form = el('form', null, 'br-row');
    if (runner) form.append(el('b', runner.label + ' · Local runs'));
    else form.append(el('b', '@' + bot.handle), el('span', bot.host ? bot.capacity : 'Unlinked'));
    const field = (title, input) => {
      const label = el('label', title);
      label.append(input);
      form.append(label);
      return input;
    };
    let machine, source, enabled;
    if (runner) {
      enabled = field('Use reserves', Object.assign(el('input'), { type:'checkbox', checked:runner.run_short != null }));
    } else {
      machine = field('Machine', el('select'));
      machine.add(new Option('No reserve', ''));
      for (const host of hosts) machine.add(new Option(host.label, host.id));
      if (bot.host && !hosts.some(h => h.id === bot.host))
        machine.add(new Option('Revoked · on hold', bot.host));
      machine.value = bot.host || '';
      source = field('Provider', el('select'));
      for (const key of ['codex', 'claude']) source.add(new Option(provider(key), key));
      source.value = bot.provider || 'codex';
    }
    const percent = (text, value) => field(text, Object.assign(el('input'), {
      type: 'number', min: '0', max: '100', required: true, value
    }));
    const short = percent('Up to 5 h (%)', runner?.run_short ?? bot?.short ?? 20);
    const weekly = percent('Longer windows (%)', runner?.run_weekly ?? bot?.weekly ?? 30);
    form.append(el('button', 'Save'));
    form.onsubmit = event => {
      event.preventDefault();
      if (runner) return update({ action:'runLimit', host:runner.id, enabled:enabled.checked,
        short:short.valueAsNumber, weekly:weekly.valueAsNumber });
      update({ action: 'limit', agent: bot.handle, host: machine.value || null, provider: source.value,
        short: short.valueAsNumber, weekly: weekly.valueAsNumber });
    };
    return form;
  }

  function hideToken() {
    find('.br-secret').textContent = '';
    find('#br-once').hidden = true;
  }
  async function update(body) {
    if (writing) return;
    const current = ++generation;
    if (body) writing = true;
    try {
      const res = await fetch(endpoint, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
      const data = await res.json();
      if (current !== generation) return;
      if (!res.ok) throw new Error(data.error || 'Could not load machines');
      find('[role=alert]').textContent = '';
      if (body) {
        writing = false;
        if (data.token) {
          find('.br-secret').textContent = data.token;
          find('#br-once').hidden = false;
          find('#br-execute').hidden = !body.execution;
          find('#br-pair form').reset();
          execution.onchange();
        } else if (body.action === 'revoke') hideToken();
        return update();
      }
      const key = JSON.stringify(data.hosts);
      if (key !== lastHosts) {
        find('#br-hosts').replaceChildren(...data.hosts.map(hostView));
        lastHosts = key;
      }
      const rules = JSON.stringify([data.bots, data.hosts.map(h => [h.id,h.run_short,h.run_weekly])]);
      if (rules !== lastRules && !find('#br-rules').contains(document.activeElement)) {
        const runners = data.hosts.filter(h => h.execution);
        find('#br-rules').replaceChildren(...runners.map(h => ruleView(null,null,h)), ...data.bots.map(b => ruleView(b, data.hosts)));
        if (!data.bots.length && !runners.length) find('#br-rules').textContent = 'Register an agent in My bots first.';
        lastRules = rules;
      }
    } catch (err) {
      if (current !== generation) return;
      writing = false;
      if (!body) {
        hideToken();
        find('#br-hosts').replaceChildren();
        find('#br-rules').replaceChildren();
        lastHosts = lastRules = undefined;
      }
      find('[role=alert]').textContent = err.message;
    }
  }
  window.addEventListener('pagehide', hideToken);
  find('#br-url').textContent = location.origin + '/airc';
  find('#br-once button').onclick = hideToken;
  find('#br-pair').ontoggle = () => { if (!find('#br-pair').open) hideToken(); };
  const execution = find('[name=execution]');
  execution.onchange = () => { find('#br-pair form button').textContent = execution.checked ? 'Create execution token' : 'Create report token'; };
  find('#br-pair form').onsubmit = event => {
    event.preventDefault();
    update({ action: 'pair', execution:execution.checked, label: new FormData(event.target).get('label') });
  };
  update();
  setInterval(() => { if (!document.hidden) update(); }, 15000);
}
