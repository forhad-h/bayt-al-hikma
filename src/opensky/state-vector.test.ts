import { describe, expect, it } from "vitest";

import { parsePositionEvent } from "../contracts/position.js";
import { STATES_EMPTY, STATES_T0, T0 } from "./__fixtures__/states-nyc.js";
import {
  parseStateVector,
  parseStates,
  parseStatesResponse,
  stateVectorRecord,
  statesToPositionEvents,
  toPositionEvent,
  type StateVector,
} from "./state-vector.js";

const [airliner, heavy, onGround, blank, noPosition] = STATES_T0.states;

describe("parseStateVector", () => {
  it("names every field of a 17-field vector", () => {
    const result = parseStateVector(airliner);
    expect(result).toEqual({
      ok: true,
      state: {
        icao24: "a4b2c1",
        callsign: "DAL1234 ",
        origin_country: "United States",
        time_position: T0 - 1,
        last_contact: T0,
        longitude: -73.7781,
        latitude: 40.6413,
        baro_altitude: 1219.2,
        on_ground: false,
        velocity: 82.3,
        true_track: 41.5,
        vertical_rate: 6.2,
        sensors: null,
        geo_altitude: 1264.9,
        squawk: "3412",
        spi: false,
        position_source: 0,
        category: null,
      },
    });
  });

  it("reads the optional category and lower-cases icao24", () => {
    const result = parseStateVector(heavy);
    expect(result.ok && result.state.icao24).toBe("4b1805");
    expect(result.ok && result.state.category).toBe(6);
  });

  it("skips a vector without a position", () => {
    expect(parseStateVector(noPosition)).toEqual({ ok: false, reason: "no_position" });
  });

  it.each([
    ["not an array", "a4b2c1"],
    ["too short", ["deadbe", "BAD", "Nowhere"]],
    ["bad icao24", ["zzzzzz", null, "X", 1, 1, 0, 0, 0, false, 0, 0, 0, null, 0, null, false, 0]],
    [
      "string latitude",
      ["a4b2c1", null, "X", 1, 1, 0, "40", 0, false, 0, 0, 0, null, 0, null, false, 0],
    ],
    [
      "no last_contact",
      ["a4b2c1", null, "X", 1, null, 0, 0, 0, false, 0, 0, 0, null, 0, null, false, 0],
    ],
    [
      "on_ground not boolean",
      ["a4b2c1", null, "X", 1, 1, 0, 0, 0, 0, 0, 0, 0, null, 0, null, false, 0],
    ],
    [
      "latitude out of range",
      ["a4b2c1", null, "X", 1, 1, 0, 95, 0, false, 0, 0, 0, null, 0, null, false, 0],
    ],
  ])("rejects %s", (_label, raw) => {
    const result = parseStateVector(raw);
    expect(result.ok).toBe(false);
  });
});

const state = (raw: unknown): StateVector => {
  const result = parseStateVector(raw);
  if (!result.ok) throw new Error(`fixture did not parse: ${result.reason}`);
  return result.state;
};

describe("toPositionEvent", () => {
  it("maps an airborne state to a valid position event", () => {
    const event = toPositionEvent(state(airliner));
    expect(event).toEqual({
      schema_version: 1,
      event_id: `opensky:a4b2c1:${T0 - 1}`,
      source: "opensky",
      external_id: "a4b2c1",
      asset_type: "aircraft",
      callsign: "DAL1234",
      ts: new Date((T0 - 1) * 1000).toISOString(),
      lat: 40.6413,
      lon: -73.7781,
      speed_mps: 82.3,
      heading_deg: 41.5,
      altitude_m: 1219.2,
      asset_metadata: { origin_country: "United States" },
    });
    expect(parsePositionEvent(event).ok).toBe(true);
  });

  it("prefers geometric altitude when asked, and keeps the category", () => {
    const event = toPositionEvent(state(airliner), { altitude: "geo", source: "opensky-sim" });
    expect(event?.altitude_m).toBe(1264.9);
    expect(event?.source).toBe("opensky-sim");
    expect(toPositionEvent(state(heavy))?.asset_metadata).toMatchObject({ category: 6 });
  });

  it("falls back to the other altitude and blanks a padding-only callsign", () => {
    const ground = toPositionEvent(state(onGround), { fallbackToLastContact: true });
    expect(ground?.altitude_m).not.toBeNull();
    expect(
      toPositionEvent(state(blank), { fallbackToLastContact: true })?.callsign ?? null,
    ).toBeNull();
  });

  it("drops a state without a position time unless told to use last_contact", () => {
    const raw = [...(airliner as unknown[])];
    raw[3] = null;
    expect(toPositionEvent(state(raw))).toBeNull();
    expect(toPositionEvent(state(raw), { fallbackToLastContact: true })?.ts).toBe(
      new Date(T0 * 1000).toISOString(),
    );
  });

  it("nulls a negative speed and an out-of-range heading so the event stays valid", () => {
    const raw = [...(airliner as unknown[])];
    raw[9] = -1;
    raw[10] = 400;
    const event = toPositionEvent(state(raw));
    expect(event?.speed_mps).toBeNull();
    expect(event?.heading_deg).toBeNull();
    expect(parsePositionEvent(event).ok).toBe(true);
  });

  it("names the raw fields for a raw_payload column", () => {
    const record = stateVectorRecord(state(airliner));
    expect(record).toMatchObject({ icao24: "a4b2c1", baro_altitude: 1219.2 });
    expect("category" in record).toBe(false);
    expect(stateVectorRecord(state(heavy))["category"]).toBe(6);
  });
});

describe("parseStates", () => {
  it("parses a response, counts skips and keeps the newest duplicate", () => {
    const parsed = parseStates(STATES_T0);
    expect(parsed.states.map((s) => s.icao24).sort()).toEqual([
      "4b1805",
      "a00001",
      "a1b2c3",
      "a4b2c1",
    ]);
    expect(parsed.skipped).toEqual({ malformed: 2, no_position: 1 });
    expect(parsed.duplicates).toBe(1);
    expect(parsed.states.find((s) => s.icao24 === "a4b2c1")?.latitude).toBe(40.6413);
  });

  it("handles an empty box", () => {
    expect(parseStates(STATES_EMPTY)).toEqual({
      states: [],
      skipped: { malformed: 0, no_position: 0 },
      duplicates: 0,
    });
  });

  it("maps a whole response to events that all validate", () => {
    const events = statesToPositionEvents(STATES_T0, { fallbackToLastContact: true });
    expect(events).toHaveLength(4);
    for (const event of events) expect(parsePositionEvent(event)).toEqual({ ok: true, event });
  });
});

describe("parseStatesResponse", () => {
  it("accepts the documented shape", () => {
    expect(parseStatesResponse(STATES_EMPTY)).toEqual(STATES_EMPTY);
  });

  it.each([null, [], { states: [] }, { time: "x", states: [] }, { time: 1, states: {} }])(
    "rejects %j",
    (body) => {
      expect(() => parseStatesResponse(body)).toThrow(TypeError);
    },
  );
});
