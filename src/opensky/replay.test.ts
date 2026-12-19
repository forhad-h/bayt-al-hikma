import { describe, expect, it } from "vitest";

import { STATES_T0 } from "./__fixtures__/states-nyc.js";
import { advanceStateArray, ReplaySource } from "./replay.js";
import { statesToPositionEvents } from "./state-vector.js";

describe("ReplaySource", () => {
  it("replays a saved response as live data, moving airborne aircraft only", () => {
    let now = 1_800_000_000_000;
    const source = new ReplaySource(STATES_T0, () => now);
    const first = statesToPositionEvents(source.fetchStates(), { fallbackToLastContact: true });
    now += 60_000;
    const second = statesToPositionEvents(source.fetchStates(), { fallbackToLastContact: true });
    expect(second).toHaveLength(first.length);
    const airborne = (events: typeof first) => events.find((e) => e.external_id === "a4b2c1")!;
    expect(airborne(second).ts).toBe(new Date(now).toISOString());
    expect(airborne(second).lat).not.toBe(airborne(first).lat);
    const ground = (events: typeof first) => events.find((e) => e.external_id === "a1b2c3")!;
    expect([ground(second).lat, ground(second).lon]).toEqual([
      ground(first).lat,
      ground(first).lon,
    ]);
  });

  it("moves about the right distance", () => {
    // 100 m/s due north for 1000 s is 100 km, about 0.899 degrees of latitude.
    const raw = ["x", null, "X", 0, 0, 8, 47, 1000, false, 100, 0, 0, null, 1000, null, false, 0];
    const out = advanceStateArray(raw, 1000, 5);
    expect(out[6]).toBeCloseTo(47.899, 2);
    expect(out[5]).toBeCloseTo(8, 6);
    expect(out[3]).toBe(5);
    expect(out[4]).toBe(5);
  });
});
