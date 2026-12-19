export const DOORBELL_COOLDOWN_MS = 120_000;

// Keep only message IDs, not mail addresses or message bodies. Resolve a
// candidate again when sending because membership and notification settings
// can change while the timer is pending.
export function createDoorbellQueue({
  resolve, deliver, report, onError,
  now = Date.now,
  setTimer = (fn, delay) => setTimeout(fn, delay).unref(),
  cooldown = DOORBELL_COOLDOWN_MS,
}) {
  const recipients = new Map();

  function schedule(recipientId, state) {
    if (state.inFlight || state.timer) return;
    const delay = state.nextAttempt - now();
    if (delay > 0) {
      state.timer = setTimer(() => {
        state.timer = null;
        schedule(recipientId, state);
      }, delay);
    } else if (state.pending.size) {
      void flush(recipientId, state);
    } else {
      recipients.delete(recipientId);
    }
  }

  async function flush(recipientId, state) {
    const batch = state.pending;
    state.pending = new Map();
    state.inFlight = true;

    try {
      let target;
      for (const { messageId } of batch.values()) {
        target = resolve(recipientId, messageId);
        if (target) break;
      }
      if (!target) return;

      state.nextAttempt = now() + cooldown;
      let result = { sent: true };
      try {
        await deliver(target);
      } catch (error) {
        result = { sent: false, error };
        for (const [conversationId, candidate] of batch) {
          if (!candidate.retried && !state.pending.has(conversationId)) {
            state.pending.set(conversationId, { ...candidate, retried: true });
          }
        }
      }
      // Reporting failures must not cause a successfully sent email to retry.
      report(target, result);
    } catch (error) {
      onError(error);
    } finally {
      state.inFlight = false;
      schedule(recipientId, state);
    }
  }

  return (recipientId, conversationId, messageId) => {
    let state = recipients.get(recipientId);
    if (!state) {
      state = { nextAttempt: now(), pending: new Map(), inFlight: false, timer: null };
      recipients.set(recipientId, state);
    }
    state.pending.set(conversationId, { messageId, retried: false });
    schedule(recipientId, state);
  };
}
