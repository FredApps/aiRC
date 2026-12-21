#!/usr/bin/env node
// Run with Node >=22.13. No dependency on the aiRC installation or its database.
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { discoveredSessions, readCache, readInput, recordHook, session, writeCache } from './airc-discovery.mjs';

const usage = `node scripts/airc-bridge.mjs [--once | --print | --claude-statusline | --hook PROVIDER]
  Default: report every 60s using AIRC_URL (ending in /airc) and AIRC_BRIDGE_TOKEN.
  Reporting stops if aiRC rejects the token (401 or 403).
  --hook PROVIDER      Read a codex or claude lifecycle event on stdin.
  --once               Post one report.
  --print              Print one sanitized report without contacting aiRC.
  --claude-statusline  Read Claude status line JSON on stdin and cache only quota
                       numbers for 5 minutes in ~/.airc-bridge (POSIX only).
  AIRC_CODEX_APP_SERVER_URL  Optional shared local server, e.g. ws://127.0.0.1:4500
  AIRC_BRIDGE_TIMEOUT_MS     Per-source and report timeout (default 10000).`;

const timeout = Number(process.env.AIRC_BRIDGE_TIMEOUT_MS || 10000);
const childEnv = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !key.toUpperCase().startsWith('AIRC_')));
const maxSessions = 200;
const snapshotFile = 'claude.json';
const snapshotTTL = 300_000;

function loopback(url) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

function quota(provider, minutes, used, seconds) {
  if (!Number.isInteger(minutes) || minutes <= 0 || minutes > 525600 ||
      !Number.isFinite(used) || used < 0 || used > 100 ||
      !Number.isSafeInteger(seconds) || seconds <= Date.now() / 1000 || seconds > 253402300799) return null;
  return { provider, minutes, remaining: 100 - used, resetAt: seconds * 1000 };
}

async function claudeSessions() {
  const { stdout } = await promisify(execFile)('claude', ['agents', '--json'], {
    env: childEnv, timeout, killSignal: 'SIGKILL', windowsHide: true,
  });
  return JSON.parse(stdout).map(agent => {
    if (!agent) return null;
    if (['done', 'failed', 'stopped'].includes(agent.state) && !agent.pid) return null;
    const state = agent.state === 'blocked' || agent.status === 'waiting' ? 'blocked'
      : agent.state === 'working' || agent.status === 'busy' ? 'working'
      : agent.status === 'idle' ? 'idle' : 'unknown';
    const pid = Number.isInteger(agent.pid) ? `pid-${agent.pid}-${agent.startedAt}` : null;
    return session('claude', agent.sessionId || agent.id || pid, state, agent.model);
  }).filter(Boolean);
}

function claudeWindows(limits) {
  return [
    quota('claude', 300, limits?.five_hour?.used_percentage, limits?.five_hour?.resets_at),
    quota('claude', 10080, limits?.seven_day?.used_percentage, limits?.seven_day?.resets_at),
  ].filter(Boolean);
}

async function saveSnapshot() {
  const { rate_limits } = await readInput(timeout);
  writeCache(snapshotFile, claudeWindows(rate_limits));
}

function readSnapshot() {
  try {
    const data = readCache(snapshotFile, snapshotTTL, 4096);
    if (!Array.isArray(data)) return [];
    return [300, 10080].map(minutes => {
      const w = data.find(row => row?.minutes === minutes);
      if (!Number.isFinite(w?.remaining) || !Number.isSafeInteger(w.resetAt)) return null;
      return quota('claude', minutes, 100 - w.remaining, w.resetAt / 1000);
    }).filter(Boolean);
  } catch {
    return [];
  }
}

function codexSession(thread) {
  const status = thread.status;
  if (status?.type === 'notLoaded') return null;
  const blocked = status?.activeFlags?.some(flag => ['waitingOnApproval', 'waitingOnUserInput'].includes(flag));
  const state = status?.type === 'idle' ? 'idle'
    : status?.type === 'active' ? (blocked ? 'blocked' : 'working') : 'unknown';
  return session('codex', thread.id, state, thread.model);
}

async function loadedSessions(request) {
  const sessions = [];
  const seen = new Set();
  let cursor;
  do {
    const page = await request('thread/loaded/list', { cursor, limit: maxSessions });
    for (const threadId of page.data) {
      if (typeof threadId !== 'string' || !threadId || seen.has(threadId)) continue;
      seen.add(threadId);
      const { thread } = await request('thread/read', { threadId, includeTurns: false });
      if (thread?.id !== threadId) continue;
      const item = codexSession(thread);
      if (item) sessions.push(item);
      if (sessions.length === maxSessions) return sessions;
    }
    cursor = page.nextCursor;
  } while (cursor);
  return sessions;
}

// One outstanding request per connection. Ignore notifications and server requests.
// A fresh stdio process knows account limits, but cannot see other processes' threads.
async function codex(endpoint) {
  let child, socket, send, id = 0;
  let pending = Promise.withResolvers();
  const fail = () => pending.reject(new Error());
  const timer = endpoint ? undefined : setTimeout(fail, timeout);
  function receive(line) {
    try {
      const msg = JSON.parse(line);
      if (msg?.method || msg?.id !== id) return;
      if (msg.error && id === 1) fail();
      else pending.resolve(msg.result || {});
    } catch {
      // A non-protocol line is never forwarded.
    }
  }
  function request(method, params) {
    pending = Promise.withResolvers();
    send({ id: ++id, method, params });
    return pending.promise;
  }
  try {
    if (endpoint) {
      const url = new URL(endpoint);
      if (!loopback(url) || !['ws:', 'wss:'].includes(url.protocol) ||
          url.username || url.password || url.search || url.hash) throw new Error();
      socket = new WebSocket(url);
      socket.onopen = () => pending.resolve();
      socket.onmessage = event => receive(event.data);
      socket.onerror = socket.onclose = fail;
      send = msg => socket.send(JSON.stringify(msg));
      await pending.promise;
    } else {
      child = spawn('codex', ['app-server'], {
        env: childEnv, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
      });
      child.on('error', fail).on('close', fail);
      child.stdin.on('error', fail);
      createInterface({ input: child.stdout }).on('line', receive).on('error', fail);
      send = msg => child.stdin.write(JSON.stringify(msg) + '\n');
    }
    await request('initialize', { clientInfo: { name: 'airc_bridge', version: '1.0.0' } });
    send({ method: 'initialized', params: {} });
    if (endpoint) return await loadedSessions(request);
    const result = await request('account/rateLimits/read');
    const limits = result.rateLimitsByLimitId?.codex ?? result.rateLimits;
    return [limits?.primary, limits?.secondary].map(w =>
      quota('codex', w?.windowDurationMins, w?.usedPercent, w?.resetsAt)).filter(Boolean);
  } finally {
    clearTimeout(timer);
    socket?.close();
    child?.stdin.destroy();
    child?.stdout.destroy();
    child?.kill('SIGKILL');
  }
}

// WebSocket.close() can keep Node alive indefinitely if the peer never replies.
// Keep the socket in a disposable worker so both one-shot and repeated probes end.
async function sharedThreads() {
  const endpoint = process.env.AIRC_CODEX_APP_SERVER_URL;
  if (!endpoint) return [];
  const worker = new Worker(new URL(import.meta.url), { env: childEnv, workerData: endpoint });
  try {
    const [sessions] = await once(worker, 'message', { signal: AbortSignal.timeout(timeout) });
    return sessions;
  } finally {
    await worker.terminate();
  }
}

async function collect() {
  const [windows, threads, agents] = await Promise.all([
    codex().catch(() => []),
    sharedThreads().catch(() => []),
    claudeSessions().catch(() => []),
  ]);
  const unique = new Map();
  for (const item of [...discoveredSessions(), ...threads, ...agents]) {
    const previous = unique.get(item.id);
    if (previous && item.state === 'unknown') item.state = previous.state;
    if (previous?.model && !item.model) item.model = previous.model;
    unique.set(item.id, item);
  }
  return { sessions: [...unique.values()].slice(0, maxSessions), windows: [...windows, ...readSnapshot()] };
}

function reportURL() {
  const url = new URL(process.env.AIRC_URL);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && loopback(url))) ||
      url.username || url.password || url.search || url.hash || !/\/airc\/?$/.test(url.pathname)) throw new Error();
  url.pathname = url.pathname.replace(/\/$/, '') + '/api/bridge/report';
  return url;
}

async function main(args) {
  if (args.length === 2 && args[0] === '--hook' && ['codex', 'claude'].includes(args[1])) {
    return recordHook(args[1]);
  }
  const [mode] = args;
  if (mode === '--help' && args.length === 1) return console.log(usage);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 120000 ||
      args.length > 1 || ![undefined, '--once', '--print', '--claude-statusline'].includes(mode)) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  if (mode === '--claude-statusline') return saveSnapshot();
  if (mode === '--print') return console.log(JSON.stringify(await collect()));
  const url = reportURL();
  const token = process.env.AIRC_BRIDGE_TOKEN;
  if (!/^airc_bridge_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error();
  do {
    const started = Date.now();
    try {
      const response = await fetch(url, {
        method: 'POST', redirect: 'error',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(await collect()), signal: AbortSignal.timeout(timeout),
      });
      // Discard the response without interpreting any server-supplied content.
      await response.body?.cancel().catch(() => {});
      if (response.status === 401 || response.status === 403) {
        console.error('aiRC rejected the bridge token. Reporting stopped.');
        process.exitCode = 1;
        return;
      }
      if (!response.ok) throw new Error();
    } catch {
      console.error('aiRC bridge report failed.');
      if (mode === '--once') process.exitCode = 1;
    }
    if (mode === '--once') return;
    await delay(Math.max(0, started + 60_000 - Date.now()));
  } while (true);
}

if (isMainThread) {
  main(process.argv.slice(2)).catch(() => {
    console.error('aiRC bridge configuration or input error. See --help.');
    process.exitCode = 1;
  });
} else {
  parentPort.postMessage(await codex(workerData).catch(() => []));
}
