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
export const DOORBELL_MAX_PENDING = 100;
export const DOORBELL_MAX_ATTEMPTS = 8;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_CAP_MS = 30 * 60_000;

export function createDoorbellQueue({
  resolve, deliver, report, onError,
  store = null,
  now = Date.now,
  setTimer = (fn, delay) => setTimeout(fn, delay).unref(),
  random = Math.random,
  cooldown = DOORBELL_COOLDOWN_MS,
  maxAttempts = DOORBELL_MAX_ATTEMPTS,
}) {
  const recipients = new Map();

  function persist(recipientId, state) {
    if (!store) return;
    try {
      if (!state.pendingIds.length && !state.overflow) store.clear(recipientId);
      else store.save(recipientId, {
        messageIds: [...state.pendingIds], overflow: state.overflow,
        attempts: state.attempts, nextAttempt: state.nextAttempt,
      });
    } catch (error) { onError(error); }
  }

  function schedule(recipientId, state) {
    if (state.inFlight || state.timer) return;
    const delay = state.nextAttempt - now();
    if (!state.pendingIds.length && !state.overflow && delay <= 0) { recipients.delete(recipientId); return; }
    if (delay > 0) {
      state.timer = setTimer(() => {
        state.timer = null;
        schedule(recipientId, state);
      }, delay);
    } else if (state.pendingIds.length || state.overflow) {
      void flush(recipientId, state);
    } else {
      recipients.delete(recipientId);
    }
  }

  function backoffMs(attempts, error) {
    const retryAfter = Number(error?.retryAfterMs);
    const base = Number.isFinite(retryAfter) && retryAfter > 0
      ? Math.min(retryAfter, BACKOFF_CAP_MS)
      : Math.min(BACKOFF_BASE_MS * 2 ** (attempts - 1), BACKOFF_CAP_MS);
    return base + Math.floor(random() * Math.min(30_000, base / 4));
  }

  async function flush(recipientId, state) {
    const batchIds = state.pendingIds;
    const batchOverflow = state.overflow;
    state.pendingIds = [];
    state.overflow = 0;
    state.inFlight = true;
    try {
      const targets = [];
      for (const messageId of batchIds) {
        const target = resolve(recipientId, messageId);
        if (target) targets.push(target);
      }
      if (!targets.length) {
        // Everything pending was read, deleted or revoked meanwhile.
        state.attempts = 0;
        persist(recipientId, state);
        return;
      }
      let result = { sent: true, count: targets.length + batchOverflow };
      try {
        await deliver(targets, batchOverflow);
      } catch (error) {
        state.attempts += 1;
        const terminal = state.attempts >= maxAttempts;
        result = { sent: false, error, count: targets.length + batchOverflow,
          attempts: state.attempts, terminal };
        if (terminal) {
          state.attempts = 0;
          state.nextAttempt = now() + cooldown;
        } else {
          // Keep the whole batch pending; newer arrivals join it.
          state.pendingIds = [...batchIds, ...state.pendingIds].slice(0, DOORBELL_MAX_PENDING);
          state.overflow += batchOverflow;
          state.nextAttempt = now() + backoffMs(state.attempts, error);
        }
      }
      if (result.sent) {
        state.attempts = 0;
        state.nextAttempt = now() + cooldown;
      }
      persist(recipientId, state);
      // Reporting failures must not cause a successfully sent email to retry.
      report(targets, result);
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
      state = { pendingIds: [], overflow: 0, attempts: 0, nextAttempt: now(),
        inFlight: false, timer: null };
      recipients.set(recipientId, state);
    }
    return state;
  }

  // Resume durable pending wakes after a restart.
  if (store) {
    try {
      for (const row of store.loadAll()) {
        const state = stateFor(row.recipientId);
        state.pendingIds = [...row.messageIds].slice(0, DOORBELL_MAX_PENDING);
        state.overflow = row.overflow || 0;
        state.attempts = row.attempts || 0;
        state.nextAttempt = row.nextAttempt || now();
        schedule(row.recipientId, state);
      }
    } catch (error) { onError(error); }
  }

  return (recipientId, conversationId, messageId) => {
    const state = stateFor(recipientId);
    if (!state.pendingIds.includes(messageId)) {
      if (state.pendingIds.length < DOORBELL_MAX_PENDING) state.pendingIds.push(messageId);
      else state.overflow += 1;
    }
    persist(recipientId, state);
    schedule(recipientId, state);
  };
}
