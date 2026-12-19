/**
 * When to poll next, shared by every poller (Ibn Majid's and Nizam al-Mulk's
 * rules, which agreed): the normal interval after a success, the upstream's
 * retry-after (never sooner than the interval) after a rate limit, and
 * exponential backoff capped at `maxBackoffMs` after any other failure.
 */
export interface PollDelayInput {
  readonly intervalMs: number;
  /** Consecutive failures so far, counting the one just seen; 0 after a success. */
  readonly failures: number;
  /** Set when the last attempt was rate limited and the upstream said how long to wait. */
  readonly retryAfterMs?: number | null;
  /** Whether the last attempt was rate limited (without a retry-after, backoff applies). */
  readonly rateLimited?: boolean;
  /** Default 30 minutes. */
  readonly maxBackoffMs?: number;
}

export function nextPollDelayMs(input: PollDelayInput): number {
  const { intervalMs, failures } = input;
  const maxBackoffMs = Math.max(input.maxBackoffMs ?? 30 * 60_000, intervalMs);
  if (input.rateLimited && input.retryAfterMs != null && input.retryAfterMs > 0) {
    return Math.max(input.retryAfterMs, intervalMs);
  }
  if (failures <= 0) return intervalMs;
  return Math.min(intervalMs * 2 ** Math.min(failures - 1, 16), maxBackoffMs);
}

/** A sleep that resolves early (without throwing) when `signal` aborts. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}
