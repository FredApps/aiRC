import { randomBytes } from 'node:crypto';
import { id } from './util.mjs';

const providers = ['codex', 'claude'];
const slug = value => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,96}$/.test(value);
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

function cleanReport({ sessions, windows }) {
  if (!Array.isArray(sessions) || sessions.length > 200 || !Array.isArray(windows) || windows.length > 16)
    fail('Invalid bridge snapshot');
  return {
    sessions: sessions.map(s => {
      if (!s || !providers.includes(s.provider) || !slug(s.id) || (s.model != null && !slug(s.model)) ||
          !['working', 'idle', 'blocked', 'unknown'].includes(s.state)) fail('Invalid session');
      return { id: s.id, provider: s.provider, model: s.model, state: s.state };
    }),
    windows: windows.map(w => {
      if (!w || !providers.includes(w.provider) || !Number.isInteger(w.minutes) || w.minutes < 1 || w.minutes > 525600 ||
          !Number.isFinite(w.remaining) || w.remaining < 0 || w.remaining > 100 ||
          !Number.isSafeInteger(w.resetAt) || w.resetAt < 1 || w.resetAt > 8640000000000000) fail('Invalid usage window');
      return { provider: w.provider, minutes: w.minutes, remaining: w.remaining, resetAt: w.resetAt };
    })
  };
}

export function createBridges({ db, sha, now }) {
  // Telemetry expires on restart. Persist only pairing credentials and owner preferences.
  const reports = new Map();
  const findHost = db.prepare(`SELECT b.id FROM bridges b JOIN members m ON b.owner_id=m.id
    WHERE b.token_hash=? AND (?=0 OR b.execution=1) AND m.type='human' AND m.status='active'`);
  const byOwner = db.prepare('SELECT id,label,execution,run_short,run_weekly FROM bridges WHERE owner_id=? ORDER BY label');
  const policy = db.prepare('SELECT * FROM bridge_limits WHERE owner_id=? AND agent_id=?');
  function latest(host) {
    const report = reports.get(host);
    if (report && now() - report.at < 180000) return report;
    reports.delete(host);
  }
  function capacity(bot) {
    if (!bot.owner_id) return 'available';
    const rule = policy.get(bot.owner_id, bot.id);
    if (!rule) return 'available';
    return reserve(rule);
  }
  function runCapacity(host, provider) {
    const row = db.prepare('SELECT run_short,run_weekly FROM bridges WHERE id=?').get(host);
    if (!row) return 'unknown';
    if (row.run_short === null) return 'available';
    return reserve({ bridge_id:host, provider, short:row.run_short, weekly:row.run_weekly });
  }
  function reserve(rule) {
    const windows = latest(rule.bridge_id)?.windows.filter(w => w.provider === rule.provider);
    if (!windows?.length || windows.some(w => w.resetAt <= now())) return 'unknown';
    const margin = Math.min(...windows.map(w => w.remaining - (w.minutes <= 300 ? rule.short : rule.weekly)));
    return margin <= 0 ? 'paused' : margin <= 10 ? 'low' : 'available';
  }
  function authorize(header, execution = false) {
    const token = /^Bearer (airc_(?:bridge|runner)_[\w-]{43})$/.exec(header || '')?.[1];
    const host = token && findHost.get(sha(token), Number(execution));
    if (!host || (execution && !token.startsWith('airc_runner_'))) fail('Invalid bridge token', 401);
    return host.id;
  }
  function report(host, body) {
    if (!db.prepare('SELECT 1 FROM bridges WHERE id=?').get(host)) fail('Bridge revoked', 401);
    reports.set(host, { ...cleanReport(body), at: now() });
  }
  function snapshot(member) {
    const hosts = byOwner.all(member.id).map(host => {
      const live = latest(host.id);
      return { ...host, online: !!live, sessions: live?.sessions || [],
        windows: live?.windows.filter(w => w.resetAt > now()) || [] };
    });
    const bots = db.prepare("SELECT id,handle,owner_id FROM members WHERE owner_id=? AND type!='human' AND status='active' ORDER BY handle").all(member.id);
    return { hosts, bots: bots.map(bot => {
      const rule = policy.get(member.id, bot.id);
      return { handle: bot.handle, host: rule?.bridge_id, provider: rule?.provider, weekly: rule?.weekly,
        short: rule?.short, capacity: capacity(bot) };
    }) };
  }
  function act(member, input) {
    const hosts = byOwner.all(member.id);
    if (input.action === 'pair') {
      const label = typeof input.label === 'string' && input.label.trim();
      if (!label || label.length > 48 || hosts.length >= 12 || hosts.some(h => h.label === label))
        fail('Use a unique machine name up to 48 characters. Maximum 12 machines.');
      const token = (input.execution === true ? 'airc_runner_' : 'airc_bridge_') + randomBytes(32).toString('base64url');
      db.prepare('INSERT INTO bridges(id,owner_id,label,token_hash,execution) VALUES(?,?,?,?,?)')
        .run(id('bridge_'), member.id, label, sha(token), Number(input.execution === true));
      return { token };
    }
    const host = hosts.find(h => h.id === input.host);
    if (input.action === 'runLimit' && host?.execution) {
      if (input.enabled !== false && ![input.short, input.weekly].every(n => Number.isInteger(n) && n >= 0 && n <= 100))
        fail('Invalid reserve settings');
      const enabled = input.enabled !== false;
      db.prepare('UPDATE bridges SET run_short=?,run_weekly=? WHERE id=?')
        .run(enabled ? input.short : null, enabled ? input.weekly : null, host.id);
      return { ok:true };
    }
    if (input.action === 'revoke' && host) {
      db.prepare('DELETE FROM bridges WHERE id=?').run(host.id);
      reports.delete(host.id);
      // Keep linked policies on hold until the owner explicitly removes or replaces them.
      return { ok: true };
    }
    if (input.action !== 'limit' || typeof input.agent !== 'string') fail('Invalid bridge action');
    const bot = db.prepare("SELECT id FROM members WHERE owner_id=? AND handle=? AND type!='human' AND status='active'")
      .get(member.id, input.agent);
    if (!bot) fail('Choose one of your agents', 403);
    if (input.host === null) {
      db.prepare('DELETE FROM bridge_limits WHERE owner_id=? AND agent_id=?').run(member.id, bot.id);
    } else {
      if (!host || !providers.includes(input.provider) ||
          ![input.short,input.weekly].every(n => Number.isInteger(n) && n >= 0 && n <= 100)) fail('Invalid reserve settings');
      db.prepare(`INSERT OR REPLACE INTO bridge_limits(owner_id,agent_id,bridge_id,provider,short,weekly)
        VALUES(?,?,?,?,?,?)`).run(member.id, bot.id, host.id, input.provider, input.short, input.weekly);
    }
    return { ok: true };
  }
  return { snapshot, act, authorize, report, capacity, runCapacity };
}
