// Loaded only by airc-bridge --execute. The host chooses all executable options.
import { execFileSync, spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

const interval = 3000;
const windows = process.platform === 'win32';

function configuration() {
  const { AIRC_RUN_DIR, AIRC_RUN_PROVIDERS, AIRC_RUN_SLOTS = '1', AIRC_ALLOW_WRITES,
    AIRC_RUN_TIMEOUT_MS = '1800000', AIRC_CODEX_MODEL = 'default', AIRC_CLAUDE_MODEL = 'default' } = process.env;
  const cwd = realpathSync(AIRC_RUN_DIR);
  const providers = AIRC_RUN_PROVIDERS.split(',').map(p => p.trim());
  const models = { codex: AIRC_CODEX_MODEL, claude: AIRC_CLAUDE_MODEL };
  const timeout = Number(AIRC_RUN_TIMEOUT_MS);
  if (!isAbsolute(AIRC_RUN_DIR) || !statSync(cwd).isDirectory() || cwd === dirname(cwd) || cwd === homedir() ||
      !/^[1-4]$/.test(AIRC_RUN_SLOTS) || !Number.isInteger(timeout) || timeout < 1 || timeout > 86400000 ||
      new Set(providers).size !== providers.length || providers.some(p => !Object.hasOwn(models, p)) ||
      Object.values(models).some(m => !/^[a-zA-Z0-9][a-zA-Z0-9._:\[\]-]{0,95}$/.test(m))) throw new Error();

  const env = { PATH: process.env.PATH.split(delimiter).filter(isAbsolute).join(delimiter) };
  if (!env.PATH) throw new Error();
  for (const key of ['HOME', 'USERPROFILE', 'SystemRoot', 'LOCALAPPDATA', 'APPDATA', 'LANG']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { cwd, env, timeout, claim: { action: 'claim', instance: crypto.randomUUID(), providers, models,
    slots: Number(AIRC_RUN_SLOTS), write: AIRC_ALLOW_WRITES === '1' } };
}

function killTree(child) {
  if (!child.pid) return;
  try {
    if (windows) execFileSync(join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
      ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore', timeout: 3000 });
    else process.kill(-child.pid, 'SIGKILL');
  } catch { child.kill('SIGKILL'); }
}

// Bound even local CLI output. Only login status may need stderr (Codex).
function invoke({ cwd, env }, signal, provider, args, prompt) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const status = prompt === undefined && provider === 'codex';
    // Windows also searches the working directory for bare executable names.
    const executable = windows ? env.PATH.split(delimiter).map(dir => join(dir, provider + '.exe'))
      .find(file => statSync(file, { throwIfNoEntry: false })?.isFile()) : provider;
    const child = spawn(executable, args, { cwd, env, detached: !windows, windowsHide: true,
      stdio: ['pipe', 'pipe', status ? 'pipe' : 'ignore'] });
    const kill = () => killTree(child);
    signal.addEventListener('abort', kill, { once: true });
    let output = '', failed = false;
    function collect(chunk) {
      if (failed) return;
      output += chunk;
      if (output.length > 8 * 1024 * 1024) {
        failed = true;
        kill();
      }
    }
    child.stdout.setEncoding('utf8').on('data', collect);
    child.stderr?.setEncoding('utf8').on('data', collect);
    child.on('error', reject);
    child.on('close', code => {
      signal.removeEventListener('abort', kill);
      if (code !== 0 || failed || signal.aborted) reject(new Error());
      else resolve(output);
    });
    child.stdin.on('error', () => { failed = true; kill(); });
    child.stdin.end(prompt);
  });
}

async function execute(config, signal, { provider, write, prompt }) {
  const { claim } = config;
  if (!claim.providers.includes(provider) || typeof write !== 'boolean' || (write && !claim.write) ||
      typeof prompt !== 'string' || !prompt.trim() || prompt.length > 8000 || prompt.includes('\0')) throw new Error();
  const model = claim.models[provider];
  const choice = model === 'default' ? [] : ['--model', model];
  const run = (args, input) => invoke(config, signal, provider, args, input);
  if (provider === 'claude') {
    const guards = ['--restricted', '--safe-mode', '--strict-mcp-config'];
    const status = JSON.parse(await run([...guards, 'auth', 'status', '--json']));
    if (!status.loggedIn || status.authMethod !== 'claude.ai') throw new Error();
    const result = JSON.parse(await run([...guards, '--print', '--output-format', 'json',
      '--no-session-persistence', '--disable-slash-commands', '--permission-prompts', 'none',
      '--permission-mode', write ? 'acceptEdits' : 'dontAsk',
      '--tools', write ? 'Read,Glob,Grep,Edit,Write' : 'Read,Glob,Grep', ...choice], prompt));
    if (result.type === 'result' && result.subtype === 'success' && !result.is_error) return result.result;
    throw new Error();
  }

  if (!/^Logged in using ChatGPT\b/m.test(await run(['login', 'status']))) throw new Error();
  // A plain read-only sandbox can still read the user's home directory.
  const access = write ? 'write' : 'read';
  const events = await run(['exec', '--ephemeral', '--ignore-user-config', '--no-subagents',
    '--json', '-c', 'forced_login_method="chatgpt"', '-c', 'approval_policy="never"', '-c', 'mcp_servers={}',
    '-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'features.hooks=false',
    '-c', 'web_search="disabled"', '-c', 'default_permissions="airc"',
    '-c', 'permissions.airc.network.enabled=false',
    '-c', `permissions.airc.filesystem={":minimal"="read",":workspace_roots"={"."="${access}",".git"="read",".codex"="read",".agents"="read"}}`,
    ...choice, '-'], prompt);
  let message, completed = false;
  for (const line of events.split('\n')) {
    if (!line.trim()) continue;
    const { type, item } = JSON.parse(line);
    if (type === 'item.completed' && item?.type === 'agent_message') message = item.text;
    if (type === 'turn.completed') completed = true;
    if (type === 'turn.failed') throw new Error();
  }
  if (!completed) throw new Error();
  return message;
}

function clean(message, token, lease) {
  if (typeof message !== 'string' || !message.trim()) throw new Error();
  return message.replaceAll(token, '[redacted]').replaceAll(lease, '[redacted]')
    .replace(/\b(?:airc_\w+_|sk-|gh[pousr]_|github_pat_)[\w-]+/g, '[redacted]')
    .replace(/\bBearer\s+[\w.~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:\w+_)?(password|token|secret|api[_-]?key|authorization|cookie)["']?\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .slice(0, 16000);
}

export function startRunner({ url, token }) {
  const config = configuration();
  const endpoint = new URL('run', url);
  const active = new Map();

  async function post(body) {
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(interval),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok || body.action === 'finish') {
      await response.body?.cancel();
      if (!response.ok) throw new Error();
      return;
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 65536) throw new Error();
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  async function perform(job) {
    const { id, lease } = job;
    const controller = new AbortController();
    active.set(id, controller);
    const timer = setTimeout(() => controller.abort(), config.timeout);
    let pending, lost = false;
    const heartbeat = setInterval(() => {
      if (pending) return;
      pending = post({ action: 'heartbeat', id, lease }).then(reply => {
        if (reply?.ok !== true) throw new Error();
      }).catch(() => {
        lost = true;
        controller.abort();
      }).finally(() => { pending = null; });
    }, interval);
    let success = false, output = 'Local CLI execution failed.';
    try {
      output = clean(await execute(config, controller.signal, job), token, lease);
      success = true;
    } catch {
      if (controller.signal.aborted) output = 'Local CLI execution timed out.';
    } finally {
      clearTimeout(timer);
      clearInterval(heartbeat);
    }
    await pending;
    if (!lost) await post({ action: 'finish', id, lease, success, output });
  }

  async function poll() {
    if (active.size >= config.claim.slots) return;
    const { job } = await post(config.claim);
    if (!job || typeof job.id !== 'string' || !job.id || typeof job.lease !== 'string' ||
        !job.lease || active.has(job.id)) return;
    perform(job).catch(warn).finally(() => active.delete(job.id));
  }
  function warn() { console.error('aiRC runner request failed.'); }
  function tick() { poll().catch(warn).finally(() => setTimeout(tick, interval)); }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => {
      for (const controller of active.values()) controller.abort();
      process.exit(1);
    });
  }
  tick();
}
