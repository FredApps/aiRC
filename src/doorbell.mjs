// Batched doorbell queue for Dots.
//
// A first message after an idle period rings immediately; everything that
// arrives during the cooldown is coalesced into one trailing doorbell that
// contains those messages, so a busy relay produces a few multi-message
// emails instead of one email every couple of minutes (which got the
// provider to rate-limit us and silently lose wakes).
//
// Pending wakes are durable: the store persists one row per recipient with
// the pending message IDs, attempt count and next attempt time, so a restart
// resumes instead of dropping the wake. A failed send retries with bounded
// exponential backoff and jitter, respecting a provider Retry-After when one
// is supplied; only after the attempt budget is exhausted does it give up,
// and then it reports a terminal failure instead of dropping silently. The
// final pending wake is therefore never dropped by coalescing or by a
// transient provider limit.
export const DOORBELL_COOLDOWN_MS = 15 * 60_000;
export const DOORBELL_MAX_PENDING = 1000;
export const DOORBELL_MAX_OVERFLOW_IDS = 100;
export const DOORBELL_MAX_ATTEMPTS = 8;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_CAP_MS = 30 * 60_000;

export function createDoorbellQueue({
  resolve, deliver, report, onError, resolveRecipient = null, scanEligible = null,
  store = null,
  now = Date.now,
  setTimer = (fn, delay) => setTimeout(fn, delay).unref(),
  random = Math.random,
  cooldown = DOORBELL_COOLDOWN_MS,
  maxAttempts = DOORBELL_MAX_ATTEMPTS,
  maxPending = DOORBELL_MAX_PENDING,
}) {
  const recipients = new Map();

  function persist(recipientId, state) {
    if (!store) return true;
    try {
      const ids = [...new Set([...(state.inFlightIds || []), ...state.pendingIds])];
      const overflowIds = [...new Set([...(state.inFlightOverflowIds || []), ...state.overflowIds])];
      const overflow = (state.inFlightOverflow || 0) + state.overflow;
      if (!ids.length && !overflowIds.length && !overflow && !state.discardedMin && !state.terminalState) store.clear(recipientId);
      else store.save(recipientId, {
        messageIds: ids, overflowIds, overflow,
        discardedMin: state.inFlightDiscardedMin ? Math.min(state.inFlightDiscardedMin, state.discardedMin || state.inFlightDiscardedMin) : (state.discardedMin || 0),
        discardedMax: Math.max(state.inFlightDiscardedMax || 0, state.discardedMax || 0),
        attempts: state.attempts, nextAttempt: state.nextAttempt,
        state: state.terminalState || 'pending', lastError: state.lastError || '',
      });
      state.dirty = false;
      return true;
    } catch (error) { state.dirty = true; onError(error); return false; }
  }

  function schedulePersistRetry(recipientId, state) {
    if (state.persistTimer) return;
    const generation = state.generation;
    state.persistTimer = setTimer(() => {
      state.persistTimer = null;
      // A stale timer must never clear or overwrite a newer generation's row.
      if (recipients.get(recipientId) !== state || state.generation !== generation) return;
      if (!persist(recipientId, state)) schedulePersistRetry(recipientId, state);
    }, BACKOFF_BASE_MS);
  }

  function noteDiscarded(state, id) {
    state.discardedMin = state.discardedMin ? Math.min(state.discardedMin, id) : id;
    state.discardedMax = Math.max(state.discardedMax || 0, id);
  }
  function mergeOverflowIds(state, ids) {
    const merged = [...new Set([...ids, ...state.overflowIds])];
    while (merged.length > DOORBELL_MAX_OVERFLOW_IDS) {
      noteDiscarded(state, merged.shift());
      state.overflow += 1;
    }
    state.overflowIds = merged;
  }

  function schedule(recipientId, state) {
    if (state.inFlight || state.timer || state.terminalState) return;
    const delay = state.nextAttempt - now();
    if (!state.pendingIds.length && !state.overflowIds.length && !state.overflow && !state.discardedMin && delay <= 0) { if (!state.dirty) recipients.delete(recipientId); return; }
    if (delay > 0) {
      // Chunk delays beyond Node's timer maximum; schedule() recomputes
      // against the absolute deadline when each chunk fires.
      state.timer = setTimer(() => {
        state.timer = null;
        schedule(recipientId, state);
      }, Math.min(delay, 2_147_483_647));
    } else if (state.pendingIds.length || state.overflowIds.length || state.overflow || state.discardedMin) {
      void flush(recipientId, state);
    } else if (!state.dirty) {
      recipients.delete(recipientId);
    }
  }

  function backoffMs(attempts, error) {
    const retryAfter = Number(error?.retryAfterMs);
    // A provider Retry-After is a minimum delay, never capped below it.
    const base = Number.isFinite(retryAfter) && retryAfter > 0
      ? retryAfter
      : Math.min(BACKOFF_BASE_MS * 2 ** (attempts - 1), BACKOFF_CAP_MS);
    return base + Math.floor(random() * Math.min(30_000, base / 4));
  }

  async function flush(recipientId, state) {
    const batchIds = state.pendingIds;
    const batchOverflow = state.overflow;
    const batchOverflowIds = state.overflowIds;
    state.pendingIds = [];
    state.overflow = 0;
    state.overflowIds = [];
    state.inFlight = true;
    state.inFlightDiscardedMin = state.discardedMin;
    state.inFlightDiscardedMax = state.discardedMax;
    state.inFlightIds = batchIds;
    state.inFlightOverflow = batchOverflow;
    state.inFlightOverflowIds = batchOverflowIds;
    // Durable before the provider call: a crash mid-send resumes the whole
    // batch (at-least-once) instead of losing the original wake. If the
    // durable write fails, do not send and do not claim durability: keep
    // the batch pending and retry the write after a backoff.
    if (!persist(recipientId, state)) {
      state.pendingIds = [...batchIds, ...state.pendingIds];
      state.overflow += batchOverflow;
      mergeOverflowIds(state, batchOverflowIds);
      state.inFlightIds = []; state.inFlightOverflow = 0; state.inFlightOverflowIds = [];
      state.inFlightDiscardedMin = 0; state.inFlightDiscardedMax = 0;
      state.inFlight = false;
      state.nextAttempt = now() + BACKOFF_BASE_MS;
      schedule(recipientId, state);
      return;
    }
    try {
      const targets = [];
      // True once every overflowed message is known to be ineligible: no overflow
      // at all, or an evicted range scanned exhaustively with nothing eligible.
      // Retained overflow identities are resolved below; evicted ones count in
      // batchOverflow but are only known through that scan.
      let overflowAccounted = !batchOverflow;
      for (const messageId of [...batchIds, ...batchOverflowIds]) {
        const target = resolve(recipientId, messageId);
        if (target) targets.push(target);
      }
      if (!targets.length && state.discardedMin && scanEligible) {
        // Evicted overflow identities: bounded paginated scan of the
        // discarded range for anything still eligible. The range is
        // consumed only after provider acceptance or an exhaustive
        // no-eligible resolution, never merely because the scan found one.
        const scan = scanEligible(recipientId, state.discardedMin, state.discardedMax);
        const found = Array.isArray(scan) ? scan : scan.targets;
        for (const target of found) if (target) targets.push(target);
        if (!targets.length && !Array.isArray(scan) && !scan.exhausted) {
          // Safe continuation: advance the watermark past the scanned
          // prefix and reschedule, bounding synchronous scan work.
          if (!(scan.nextMin > state.discardedMin)) {
            // No-progress cursor: treat as exhausted rather than looping.
            state.discardedMin = 0; state.discardedMax = 0;
          } else {
            state.discardedMin = scan.nextMin;
          }
          state.inFlightIds = []; state.inFlightOverflow = 0; state.inFlightOverflowIds = [];
          state.inFlightDiscardedMin = 0; state.inFlightDiscardedMax = 0;
          // Positive timer yield per continuation, never a synchronous loop.
          state.nextAttempt = now() + 10;
          persist(recipientId, state);
          return;
        }
        if (!targets.length) { state.discardedMin = 0; state.discardedMax = 0; overflowAccounted = true; }
      }
      if (!targets.length && !batchOverflow && !state.discardedMin) {
        // Everything pending was read, deleted or revoked meanwhile.
        state.attempts = 0;
        state.inFlightIds = []; state.inFlightOverflow = 0; state.inFlightOverflowIds = [];
        state.discardedMin = 0; state.discardedMax = 0;
        persist(recipientId, state);
        return;
      }
      if (!targets.length && batchOverflow && overflowAccounted) {
        // Every overflowed message now resolves ineligible (e.g. all muted or read
        // since the wake was queued): no delivery. Pending arrivals after the
        // snapshot stay queued and keep their own wake.
        state.attempts = 0;
        state.inFlightIds = []; state.inFlightOverflow = 0; state.inFlightOverflowIds = [];
        persist(recipientId, state);
        return;
      }
      if (!targets.length && batchOverflow && resolveRecipient && !resolveRecipient(recipientId)) {
        // Overflow-only wake for a suspended/revoked/mode-mismatched
        // recipient: no stale counts to a destination that no longer applies.
        state.attempts = 0;
        state.inFlightIds = []; state.inFlightOverflow = 0; state.inFlightOverflowIds = [];
        persist(recipientId, state);
        return;
      }
      let result = { sent: true, count: targets.length + batchOverflow };
      try {
        result.providerId = await deliver(targets, batchOverflow, recipientId);
      } catch (error) {
        state.attempts += 1;
        const terminal = state.attempts >= maxAttempts;
        result = { sent: false, error, count: targets.length + batchOverflow,
          attempts: state.attempts, terminal };
        state.lastError = String(error?.message ?? error).slice(0, 200);
        if (terminal) {
          // Dead-letter durably before reporting, so a crash cannot lose
          // both the wake and the terminal record.
          state.terminalState = 'terminal';
          state.pendingIds = [...batchIds, ...state.pendingIds];
          state.overflow += batchOverflow;
          mergeOverflowIds(state, batchOverflowIds);
          state.nextAttempt = now() + cooldown;
        } else {
          // Keep the whole batch pending; newer arrivals join it.
          state.pendingIds = [...batchIds, ...state.pendingIds];
          state.overflow += batchOverflow;
          mergeOverflowIds(state, batchOverflowIds);
          state.nextAttempt = now() + backoffMs(state.attempts, error);
        }
      }
      if (result.sent) {
        state.attempts = 0;
        state.lastError = '';
        // Provider acceptance consumes the snapshotted discarded range,
        // including when a retained target carried the wake.
        if (state.inFlightDiscardedMin && state.discardedMin === state.inFlightDiscardedMin) {
          if (state.discardedMax > state.inFlightDiscardedMax) {
            // New evictions arrived during the send; keep only their range.
            state.discardedMin = state.inFlightDiscardedMax + 1;
          } else {
            state.discardedMin = 0;
            state.discardedMax = 0;
          }
        }
        state.nextAttempt = now() + cooldown;
      }
      state.inFlightIds = []; state.inFlightOverflow = 0; state.inFlightOverflowIds = [];
      state.inFlightDiscardedMin = 0; state.inFlightDiscardedMax = 0;
      result.persistFailed = !persist(recipientId, state);
      if (result.persistFailed) schedulePersistRetry(recipientId, state);
      // Reporting failures must not cause a successfully sent email to retry.
      report(targets, result, recipientId);
      if (result.terminal) {
        state.terminalState = 'terminal-reported';
        state.attempts = 0;
        if (!persist(recipientId, state)) schedulePersistRetry(recipientId, state);
      }
    } catch (error) {
      onError(error);
    } finally {
      state.inFlight = false;
      schedule(recipientId, state);
    }
  }

  function stateFor(recipientId) {
    let state = recipients.get(recipientId);
    if (!state) {
      state = { pendingIds: [], overflow: 0, attempts: 0, nextAttempt: now(), inFlightIds: [], inFlightOverflow: 0, inFlightOverflowIds: [], overflowIds: [], discardedMin: 0, discardedMax: 0, inFlightDiscardedMin: 0, inFlightDiscardedMax: 0, generation: 0, dirty: false, persistTimer: null, terminalState: '', lastError: '',
        inFlight: false, timer: null };
      recipients.set(recipientId, state);
    }
    return state;
  }

  // Resume durable pending wakes after a restart.
  if (store) {
    try {
      for (const row of store.loadAll()) {
       try {
        const state = stateFor(row.recipientId);
        state.pendingIds = [...row.messageIds];
        state.overflowIds = [...(row.overflowIds || [])];
        state.overflow = row.overflow || 0;
        state.discardedMin = row.discardedMin || 0;
        state.discardedMax = row.discardedMax || 0;
        state.attempts = row.attempts || 0;
        state.nextAttempt = row.nextAttempt || now();
        state.lastError = row.lastError || '';
        if (row.state === 'terminal' || row.state === 'terminal-reported') {
          state.terminalState = row.state;
          if (row.state === 'terminal') {
            // Crashed between dead-lettering and reporting: report now.
            const targets = state.pendingIds.map(id => resolve(row.recipientId, id)).filter(Boolean);
            report(targets, { sent: false, terminal: true,
              attempts: state.attempts, count: state.pendingIds.length + state.overflow,
              error: new Error(state.lastError || 'doorbell terminal failure') }, row.recipientId);
            state.terminalState = 'terminal-reported';
            state.attempts = 0;
            persist(row.recipientId, state);
          }
          continue;
        }
        schedule(row.recipientId, state);
       } catch (error) { onError(error); }
      }
    } catch (error) { onError(error); }
  }

  return (recipientId, conversationId, messageId) => {
    const state = stateFor(recipientId);
    state.generation += 1;
    if (state.terminalState) {
      // A new arrival revives the dead-lettered batch for one more cycle;
      // eligibility is rechecked at send time as usual.
      state.terminalState = '';
      state.attempts = 0;
      state.nextAttempt = Math.min(state.nextAttempt, now());
    }
    if (!state.pendingIds.includes(messageId) && !(state.inFlightIds || []).includes(messageId)) {
      if (state.pendingIds.length + (state.inFlightIds || []).length < maxPending) state.pendingIds.push(messageId);
      else {
        // Retain the latest overflow identities so eligibility (mode,
        // unread, access) can be rechecked for them at send time.
        state.overflowIds.push(messageId);
        if (state.overflowIds.length > DOORBELL_MAX_OVERFLOW_IDS) {
          noteDiscarded(state, state.overflowIds.shift());
          state.overflow += 1;
        }
      }
    }
    persist(recipientId, state);
    schedule(recipientId, state);
  };
}
