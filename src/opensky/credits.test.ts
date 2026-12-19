import { describe, expect, it } from "vitest";

import {
  ANONYMOUS_DAILY_CREDITS,
  creditsPerRequest,
  effectivePollIntervalMs,
  minPollIntervalMs,
} from "./credits.js";

const box = (side: number) => ({ lamin: 0, lomin: 0, lamax: side, lomax: side });

describe("credit budget", () => {
  it("prices requests by box area", () => {
    expect(creditsPerRequest({ lamin: 40.4, lomin: -74.3, lamax: 41, lomax: -73.6 })).toBe(1);
    expect(creditsPerRequest(box(5))).toBe(1);
    expect(creditsPerRequest(box(10))).toBe(2);
    expect(creditsPerRequest(box(20))).toBe(3);
    expect(creditsPerRequest(box(21))).toBe(4);
    expect(creditsPerRequest(null)).toBe(4);
  });

  it("never spends more than the daily credits", () => {
    for (const cost of [1, 2, 3, 4]) {
      const interval = minPollIntervalMs(cost);
      expect(Math.floor(86_400_000 / interval) * cost).toBeLessThanOrEqual(ANONYMOUS_DAILY_CREDITS);
    }
    expect(minPollIntervalMs(1)).toBe(216_000);
    expect(minPollIntervalMs(1, 100_000)).toBe(10_000);
  });

  it("raises a requested interval to the floor but keeps a slower one", () => {
    expect(effectivePollIntervalMs(30_000, box(5))).toBe(216_000);
    expect(effectivePollIntervalMs(600_000, box(5))).toBe(600_000);
    expect(effectivePollIntervalMs(null, null)).toBe(864_000);
  });

  it("rejects a budget that cannot pay for one request", () => {
    expect(() => minPollIntervalMs(4, 3)).toThrow(RangeError);
    expect(() => minPollIntervalMs(1, 0)).toThrow(RangeError);
  });
});
