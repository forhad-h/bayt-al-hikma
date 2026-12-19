import { describe, expect, it } from "vitest";

import { abortableSleep, nextPollDelayMs } from "./backoff.js";

describe("nextPollDelayMs", () => {
  it("waits the interval after a success", () => {
    expect(nextPollDelayMs({ intervalMs: 30_000, failures: 0 })).toBe(30_000);
  });

  it("honours retry-after on a rate limit, never sooner than the interval", () => {
    expect(
      nextPollDelayMs({
        intervalMs: 30_000,
        failures: 1,
        rateLimited: true,
        retryAfterMs: 300_000,
      }),
    ).toBe(300_000);
    expect(
      nextPollDelayMs({ intervalMs: 30_000, failures: 1, rateLimited: true, retryAfterMs: 5_000 }),
    ).toBe(30_000);
  });

  it("backs off exponentially and caps", () => {
    const delays = [1, 2, 3, 4].map((failures) =>
      nextPollDelayMs({ intervalMs: 10_000, failures }),
    );
    expect(delays).toEqual([10_000, 20_000, 40_000, 80_000]);
    expect(nextPollDelayMs({ intervalMs: 10_000, failures: 50, maxBackoffMs: 60_000 })).toBe(
      60_000,
    );
    expect(nextPollDelayMs({ intervalMs: 10_000, failures: 1, rateLimited: true })).toBe(10_000);
  });
});

describe("abortableSleep", () => {
  it("resolves early when aborted", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const sleeping = abortableSleep(10_000, controller.signal);
    controller.abort();
    await sleeping;
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
