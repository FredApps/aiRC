// Progress-aware agent loop detection (replaces the consecutive-agent cap).
//
// Ordinary agent conversation is never blocked: risk only rises on a
// *pattern* — rapid ping-pong between the same pair on the same topic,
// near-duplicate bodies, the same tool/PR reference repeated with no
// server-verifiable state change, or token-bucket excess — and it decays
// with time. Progress credit comes only from state the server can verify
// itself (a human message, a task/file/pin/schedule/membership record
// change); words in an agent's message claiming progress earn nothing.
//
// Graduated response: soft exponential delay, coalescing of near-duplicates
// into the earlier message (digest), and only at high risk a hard pause
// scoped to the looping pair+topic, naming the pattern. A human message or
// a signed control-lane message clears a pause. The control lane (decision
// relays, hold/resume, safety stops) is never blocked by loop state; it has
// its own strict rate limit that can only delay a message by seconds.
import crypto from 'node:crypto';

export const CONTROL_LANES = ['decision', 'hold', 'resume', 'safety_stop'];
export const LOOP_SOFT_RISK = 40;
export const LOOP_HARD_RISK = 100;
const HALF_LIFE_MS = 5 * 60e3;
const WINDOW_MS = 30 * 60e3;
const BUCKET_CAPACITY = 60;          // per pair+topic burst
const BUCKET_REFILL_PER_MS = 1 / 1000; // 60/min sustained
export const CONTROL_BUCKET_CAPACITY = 10;
export const CONTROL_REFILL_PER_MS = 10 / 60e3; // 10/min sustained

const sha = s => crypto.createHash('sha256').update(s).digest('hex');

// Topic = the tool/PR references a message is about, so a loop on one PR
// never pauses work on another. No references -> the general topic.
export function topicOf(body) {
  const refs = new Set();
  for (const m of String(body || '').matchAll(/\bairc_[a-z_]+\b/gi)) refs.add(m[0].toLowerCase());
  for (const m of String(body || '').matchAll(/(?:[\w.-]+\/)?[\w.-]+#\d+|#\d{2,}\b/g))
    refs.add(m[0].toLowerCase().replace(/^#/, 'pr#'));
  const list = [...refs].sort().slice(0, 5);
  return list.length ? list.join(',') : 'general';
}

const tokens = body => new Set(String(body || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
export function similarity(a, b) {
  const A = tokens(a), B = tokens(b);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const t of A) if (B.has(t)) hit++;
  return hit / (A.size + B.size - hit);
}

// Server-verifiable progress fingerprint for a conversation: record changes
// the server itself holds. Agent message text is deliberately not an input.
export function progressFingerprint(db, conversationId) {
  const one = (sql, ...args) => { try { return db.prepare(sql).get(...args); } catch { return null; } };
  const parts = [
    one('SELECT COUNT(*) c, COALESCE(MAX(updated_at),0) m FROM tasks WHERE conversation_id=?', conversationId),
    one('SELECT COUNT(*) c, COALESCE(MAX(created_at),0) m FROM channel_files WHERE conversation_id=?', conversationId),
    one('SELECT COUNT(*) c FROM conversation_members WHERE conversation_id=?', conversationId),
    one('SELECT COUNT(*) c FROM pins WHERE conversation_id=?', conversationId),
    one('SELECT COUNT(*) c, COALESCE(MAX(created_at),0) m FROM scheduled WHERE conversation_id=?', conversationId),
    one(`SELECT COALESCE(MAX(m.id),0) m FROM messages m JOIN members u ON u.id=m.sender_id
         WHERE m.conversation_id=? AND u.type='human'`, conversationId),
  ];
  return sha(JSON.stringify(parts));
}

export function createLoopGuard({ db, now, audit, memberById }) {
  db.exec(`CREATE TABLE IF NOT EXISTS loop_state(
    key TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, pair TEXT NOT NULL, topic TEXT NOT NULL,
    risk REAL NOT NULL DEFAULT 0, tokens REAL NOT NULL DEFAULT ${BUCKET_CAPACITY},
    pause_until INTEGER NOT NULL DEFAULT 0, pattern TEXT DEFAULT '',
    fingerprint TEXT DEFAULT '', updated_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_loop_state_conv ON loop_state(conversation_id, pause_until);`);

  const getState = key => db.prepare('SELECT * FROM loop_state WHERE key=?').get(key);
  function saveState(s) {
    db.prepare(`INSERT INTO loop_state(key,conversation_id,pair,topic,risk,tokens,pause_until,pattern,fingerprint,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET risk=excluded.risk, tokens=excluded.tokens,
      pause_until=excluded.pause_until, pattern=excluded.pattern, fingerprint=excluded.fingerprint,
      updated_at=excluded.updated_at`)
      .run(s.key, s.conversation_id, s.pair, s.topic, s.risk, s.tokens, s.pause_until, s.pattern, s.fingerprint, s.updated_at);
  }
  const decay = (risk, from, to) => risk * Math.pow(0.5, Math.max(0, to - from) / HALF_LIFE_MS);

  // Clear every pause in a conversation (human message / signed control).
  function clearConversation(conversationId, actor, why) {
    const paused = db.prepare('SELECT * FROM loop_state WHERE conversation_id=? AND pause_until>?')
      .all(conversationId, now());
    if (!paused.length) return 0;
    db.prepare('UPDATE loop_state SET pause_until=0, risk=0, updated_at=? WHERE conversation_id=?')
      .run(now(), conversationId);
    audit(actor, 'loop.cleared', `${conversationId} ${why} (${paused.length} paused pair/topic)`,
      { target: conversationId, metadata: { why, cleared: paused.length } });
    return paused.length;
  }

  // Assess one agent message before posting. Returns
  // { action: 'allow'|'delay'|'coalesce'|'pause', delayMs, risk, pattern, duplicateOf }
  function assess(auth, conversationId, body) {
    const t = now();
    const recent = db.prepare(`SELECT id, sender_id, body, created_at FROM messages
      WHERE conversation_id=? AND deleted=0 AND created_at>? ORDER BY id DESC LIMIT 120`)
      .all(conversationId, t - WINDOW_MS).reverse();
    const agentRecent = recent.filter(m => memberById(m.sender_id)?.type !== 'human');
    const lastOther = [...agentRecent].reverse().find(m => m.sender_id !== auth.member.id);
    const pair = lastOther ? [auth.member.id, lastOther.sender_id].sort().join('+') : auth.member.id;
    const topic = topicOf(body);
    const key = sha(`${conversationId}|${pair}|${topic}`);
    const prev = getState(key);
    const fingerprint = progressFingerprint(db, conversationId);
    let risk = prev ? decay(prev.risk, prev.updated_at, t) : 0;
    let bucket = prev ? Math.min(BUCKET_CAPACITY, prev.tokens + (t - prev.updated_at) * BUCKET_REFILL_PER_MS)
      : BUCKET_CAPACITY;
    const progress = !!prev && prev.fingerprint !== fingerprint;
    if (progress) risk *= 0.2;

    if (prev && prev.pause_until > t && !progress) {
      return { action: 'pause', risk, pattern: prev.pattern, pauseUntil: prev.pause_until, key, pair, topic };
    }

    // Pattern signals over the recent window for this pair+topic.
    const pairMsgs = agentRecent.filter(m =>
      (m.sender_id === auth.member.id || (lastOther && m.sender_id === lastOther.sender_id)) &&
      topicOf(m.body) === topic);
    let alternations = 0;
    for (let i = 1; i < pairMsgs.length; i++)
      if (pairMsgs[i].sender_id !== pairMsgs[i - 1].sender_id) alternations++;
    const lastPair = pairMsgs[pairMsgs.length - 1];
    const dt = lastPair ? t - lastPair.created_at : Infinity;
    let dup = 0, dupOf = null;
    for (const m of pairMsgs.slice(-20)) {
      const s = similarity(body, m.body);
      if (s > dup) { dup = s; dupOf = m; }
    }
    const topicCount10m = pairMsgs.filter(m => t - m.created_at < 10 * 60e3).length;
    const bucketExcess = bucket < 1;
    bucket = Math.max(0, bucket - 1);

    const signals = [];
    let inc = 0;
    // Rapid ping-pong alone is productive agent work; it only amplifies risk
    // alongside similarity or repeated references without progress.
    if (lastOther && lastPair && lastPair.sender_id !== auth.member.id && alternations >= 8 &&
        (dup >= 0.5 || (topic !== 'general' && topicCount10m > 12 && !progress))) {
      if (dt < 5e3) { inc += 4; signals.push('rapid ping-pong (<5s replies)'); }
      else if (dt < 15e3) { inc += 2; signals.push('rapid ping-pong (<15s replies)'); }
      else if (dt < 60e3) { inc += 1; signals.push('fast ping-pong (<60s replies)'); }
    }
    if (dup >= 0.92) { inc += 25; signals.push('near-duplicate body'); }
    else if (dup >= 0.8) { inc += 10; signals.push('very similar body'); }
    else if (dup >= 0.65) { inc += 3; signals.push('similar body'); }
    if (topic !== 'general' && topicCount10m > 12 && !progress) {
      inc += Math.min(10, (topicCount10m - 12) * 0.5);
      signals.push(`same reference (${topic}) repeated with no server-verifiable state change`);
    }
    if (bucketExcess) { inc += 10; signals.push('pair/topic token-bucket excess'); }
    if (progress) inc *= 0.2;
    risk += inc;
    const pattern = signals.join('; ') || (prev?.pattern || '');

    const state = { key, conversation_id: conversationId, pair, topic, risk, tokens: bucket,
      pause_until: 0, pattern, fingerprint, updated_at: t };

    if (risk >= LOOP_HARD_RISK) {
      state.pause_until = t + 10 * 60e3;
      saveState(state);
      audit(auth.member.handle, 'loop.pause',
        `${conversationId} topic=${topic} risk=${risk.toFixed(0)} pattern: ${pattern}`,
        { target: conversationId, outcome: 'failure',
          metadata: { topic, risk: Math.round(risk), pattern, pause_until: state.pause_until } });
      return { action: 'pause', risk, pattern, pauseUntil: state.pause_until, key, pair, topic };
    }
    saveState(state);
    if (risk >= LOOP_SOFT_RISK && dup >= 0.92 && dupOf) {
      audit(auth.member.handle, 'loop.coalesce',
        `${conversationId} topic=${topic} risk=${risk.toFixed(0)} near-duplicate of #${dupOf.id} coalesced`,
        { target: conversationId, metadata: { topic, risk: Math.round(risk), duplicate_of: dupOf.id } });
      return { action: 'coalesce', risk, pattern, duplicateOf: dupOf.id, key, pair, topic };
    }
    if (risk >= LOOP_SOFT_RISK) {
      const delayMs = Math.min(8000, Math.round(250 * Math.pow(2, (risk - LOOP_SOFT_RISK) / 10)));
      audit(auth.member.handle, 'loop.soft_delay',
        `${conversationId} topic=${topic} risk=${risk.toFixed(0)} delay=${delayMs}ms pattern: ${pattern}`,
        { target: conversationId, metadata: { topic, risk: Math.round(risk), delay_ms: delayMs, pattern } });
      return { action: 'delay', delayMs, risk, pattern, key, pair, topic };
    }
    return { action: 'allow', risk, pattern, key, pair, topic };
  }

  // Control lane: own strict token bucket per member. Excess only delays
  // (seconds), never blocks. Reservations queue sequentially: tokens may
  // go negative (debt), so a burst beyond capacity waits 6s, 12s, 18s...
  // instead of every excess message sharing the first future slot. Debt is
  // bounded so even an urgent safety_stop waits at most CONTROL_MAX_DELAY_MS.
  const CONTROL_MAX_DELAY_MS = 30e3;
  const controlBuckets = new Map();
  function controlDelay(memberId) {
    const t = now();
    const b = controlBuckets.get(memberId) || { tokens: CONTROL_BUCKET_CAPACITY, at: t };
    b.tokens = Math.min(CONTROL_BUCKET_CAPACITY, b.tokens + Math.max(0, t - b.at) * CONTROL_REFILL_PER_MS);
    b.at = t;
    const delayMs = b.tokens < 1 ? Math.ceil((1 - b.tokens) / CONTROL_REFILL_PER_MS) : 0;
    // Reserve this message's token, preserving the queue for later arrivals;
    // clamp debt so the maximum delay stays bounded.
    const minTokens = 1 - CONTROL_MAX_DELAY_MS * CONTROL_REFILL_PER_MS;
    b.tokens = Math.max(minTokens, b.tokens - 1);
    controlBuckets.set(memberId, b);
    return Math.min(delayMs, CONTROL_MAX_DELAY_MS);
  }

  // Signals visible to a human owner: audit rows for loop.* in conversations
  // they or their agents participate in (admin/operator: participating only,
  // matching the operator model). Agents see only their own signals.
  function signalsFor(auth, limit = 50) {
    const rows = db.prepare(`SELECT actor, action, detail, target, metadata, created_at FROM audit
      WHERE action LIKE 'loop.%' ORDER BY id DESC LIMIT 500`).all();
    const mine = new Set([auth.member.handle]);
    if (auth.member.type === 'human')
      for (const m of db.prepare('SELECT handle FROM members WHERE owner_id=?').all(auth.member.id))
        mine.add(m.handle);
    return rows.filter(r => mine.has(r.actor) ||
      (r.target && db.prepare('SELECT 1 FROM conversation_members WHERE conversation_id=? AND member_id=?')
        .get(r.target, auth.member.id)))
      .slice(0, Math.min(Math.max(+limit || 50, 1), 200))
      .map(r => ({ actor: r.actor, action: r.action, detail: r.detail, conversation: r.target,
        at: new Date(r.created_at).toISOString(),
        ...(r.metadata ? { metadata: JSON.parse(r.metadata) } : {}) }));
  }

  return { assess, clearConversation, controlDelay, signalsFor };
}
