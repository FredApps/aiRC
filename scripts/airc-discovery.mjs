// Local, opt-in lifecycle hooks. Never read transcripts or persist hook payloads.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const cache = join(homedir(), '.airc-bridge');
const ttl = 15 * 60_000;
const lifecycle = {
  SessionStart: 'idle', UserPromptSubmit: 'working', PermissionRequest: 'blocked',
  PostToolUse: 'working', Stop: 'idle', Interrupt: 'idle', SessionEnd: null,
};
const events = {
  codex: lifecycle,
  claude: { ...lifecycle, PostToolUseFailure: 'working', StopFailure: 'idle' },
};

function check(path, directory, privateOnly = true) {
  const stat = fs.lstatSync(path);
  const validType = directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1;
  const forbidden = privateOnly ? 0o077 : 0o022;
  if (!validType || !process.getuid || stat.uid !== process.getuid() || (stat.mode & forbidden)) throw new Error();
  return stat;
}

function write(path, value) {
  const tmp = join(dirname(path), randomUUID());
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, path);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// Keep custom aliases, paths and other free-form metadata out of reports and hooks.
function modelSlug(value) {
  if (typeof value !== 'string' || value.length > 56) return;
  if (/^(?:gpt-\d+(?:\.\d+)?o?|o[1-9]|codex)(?:-(?:codex|mini|nano|pro|max|spark|latest|astra|sol|luna|\d+))*$/.test(value) ||
      /^(?:claude-(?:\d+-)*)?(?:opus|sonnet|haiku)(?:-(?:\d+|latest))*$/.test(value)) return value;
}

export function session(provider, key, state, model) {
  if (typeof key !== 'string' || !key.trim()) return null;
  const id = createHash('sha256').update(provider + ':' + key).digest('base64url');
  return { id, provider, state, model: modelSlug(model) };
}

export function writeCache(name, data) {
  if (!process.getuid) throw new Error();
  fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
  check(cache, true);
  const path = join(cache, name);
  if (data === null) fs.rmSync(path, { force: true });
  else write(path, data);
}

export function readCache(name, maxAge, maxBytes) {
  check(cache, true);
  const path = join(cache, name);
  const stat = check(path, false);
  const age = Date.now() - stat.mtimeMs;
  if (age >= maxAge) {
    fs.unlinkSync(path);
    return;
  }
  if (age < -1000 || stat.size > maxBytes) return;
  return JSON.parse(fs.readFileSync(path, 'utf8'));
}

function read(name) {
  try {
    const { state, model } = readCache(name, ttl, 1024) || {};
    if (!['working', 'idle', 'blocked'].includes(state)) return;
    return { state, model: modelSlug(model) };
  } catch {
    // A missing, unsafe or malformed record must not hide other sessions.
  }
}

export function discoveredSessions() {
  const sessions = [];
  try {
    check(cache, true);
    for (const name of fs.readdirSync(cache)) {
      const match = /^(codex|claude)-([\w-]{43})\.json$/.exec(name);
      if (!match) continue;
      const data = read(name);
      if (data && sessions.length < 200) sessions.push({ id: match[2], provider: match[1], ...data });
    }
  } catch {
    // Discovery is optional.
  }
  return sessions;
}

export async function readInput(timeout) {
  const timer = setTimeout(() => process.stdin.destroy(new Error()), timeout);
  let input = '';
  try {
    for await (const chunk of process.stdin.setEncoding('utf8')) {
      input += chunk;
      if (input.length > 1_048_576) throw new Error();
    }
  } finally {
    clearTimeout(timer);
  }
  return JSON.parse(input);
}

export async function recordHook(provider) {
  if (!process.getuid || !Object.hasOwn(events, provider)) throw new Error();
  const { session_id: key, hook_event_name: event, model, agent_id } = await readInput(5000);
  if (agent_id || typeof event !== 'string' || !Object.hasOwn(events[provider], event)) return;
  const state = events[provider][event];
  const item = session(provider, key, state, model);
  if (!item) throw new Error();
  const name = provider + '-' + item.id + '.json';
  if (state === null) return writeCache(name, null);
  // Claude usually supplies model only on SessionStart.
  writeCache(name, { state, model: model === undefined ? read(name)?.model : item.model });
}

function configure(provider, install) {
  const codex = provider === 'codex';
  const dir = codex ? process.env.CODEX_HOME || join(homedir(), '.codex')
    : process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  if (!process.getuid || !isAbsolute(dir)) throw new Error();
  const file = join(dir, codex ? 'hooks.json' : 'settings.json');
  if (install) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  else if (!fs.existsSync(dir)) return;
  check(dir, true, false);
  let settings = {};
  if (fs.lstatSync(file, { throwIfNoEntry: false })) {
    check(file, false, false);
    settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error();
  const hooks = settings.hooks === undefined ? {} : settings.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) throw new Error();

  const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
  const bridge = join(import.meta.dirname, 'airc-bridge.mjs');
  const command = `${quote(process.execPath)} ${quote(bridge)} --hook ${provider}`;
  const group = { hooks: [{ type: 'command', command }] };
  let changed = false;
  for (const event of Object.keys(events[provider])) {
    const groups = hooks[event] === undefined ? [] : hooks[event];
    if (!Array.isArray(groups)) throw new Error();
    const index = groups.findIndex(g => isDeepStrictEqual(g, group));
    if (install && index === -1) hooks[event] = [...groups, group];
    else if (!install && index !== -1) {
      groups.splice(index, 1);
      if (!groups.length) delete hooks[event];
    } else continue;
    changed = true;
  }
  if (!changed) return;
  if (Object.keys(hooks).length) settings.hooks = hooks;
  else delete settings.hooks;
  write(file, settings);
}

if (process.argv[1] === import.meta.filename) {
  const [, , action, provider, ...extra] = process.argv;
  if (!['--install', '--uninstall'].includes(action) || !Object.hasOwn(events, provider) || extra.length) {
    console.error('Usage: node scripts/airc-discovery.mjs --install|--uninstall codex|claude');
    process.exitCode = action === '--help' ? 0 : 2;
  } else {
    try {
      configure(provider, action === '--install');
      if (action === '--install') console.log('Review the hooks in /hooks and restart the provider session.');
    } catch {
      console.error('Cannot update hooks. Check POSIX ownership, permissions and JSON settings.');
      process.exitCode = 1;
    }
  }
}
