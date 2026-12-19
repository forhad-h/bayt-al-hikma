import { readFileSync } from "node:fs";

import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";

import {
  assetKey,
  decodePositionEvent,
  encodePositionEvent,
  parsePositionEvent,
  type PositionEvent,
} from "./position.js";

const schema = JSON.parse(
  readFileSync(new URL("../../spec/position-event.v1.schema.json", import.meta.url), "utf8"),
) as object;
const ajv = new Ajv2020({ allErrors: true, strict: true });
(addFormats as unknown as (a: Ajv2020) => void)(ajv);
const validate = ajv.compile(schema);

const valid: PositionEvent = {
  schema_version: 1,
  event_id: "opensky:a4b2c1:1797595199",
  source: "opensky",
  external_id: "a4b2c1",
  asset_type: "aircraft",
  callsign: "DAL1234",
  ts: "2026-12-18T11:59:59.000Z",
  lat: 40.6413,
  lon: -73.7781,
  speed_mps: 82.3,
  heading_deg: 41.5,
  altitude_m: 1219.2,
  asset_metadata: { origin_country: "United States" },
};

const minimal = {
  schema_version: 1,
  event_id: "sim:van-7:1",
  source: "fleet-mqtt",
  external_id: "van-7",
  asset_type: "vehicle",
  ts: "2026-12-18T12:00:00+06:00",
  lat: 23.8,
  lon: 90.4,
};

const invalid: Array<[string, unknown]> = [
  ["a non-object", "event"],
  ["an array", []],
  ["a wrong version", { ...valid, schema_version: 2 }],
  ["a missing id", { ...valid, event_id: undefined }],
  ["an empty id", { ...valid, event_id: "" }],
  ["an upper-case source", { ...valid, source: "OpenSky" }],
  ["an unknown asset type", { ...valid, asset_type: "drone" }],
  ["a time without offset", { ...valid, ts: "2026-12-18T12:00:00" }],
  ["a date only", { ...valid, ts: "2026-12-18" }],
  ["latitude out of range", { ...valid, lat: 91 }],
  ["longitude as text", { ...valid, lon: "-73" }],
  ["a negative speed", { ...valid, speed_mps: -1 }],
  ["heading over 360", { ...valid, heading_deg: 361 }],
  ["battery over 100", { ...valid, battery_pct: 101 }],
  ["an unknown field", { ...valid, colour: "red" }],
  ["metadata as an array", { ...valid, asset_metadata: [] }],
  ["a long callsign", { ...valid, callsign: "x".repeat(65) }],
];

describe("parsePositionEvent", () => {
  it("accepts a full and a minimal event", () => {
    expect(parsePositionEvent(valid)).toEqual({ ok: true, event: valid });
    expect(parsePositionEvent(minimal).ok).toBe(true);
    expect(parsePositionEvent({ ...valid, callsign: null, altitude_m: null }).ok).toBe(true);
  });

  it.each(invalid)("rejects %s", (_label, value) => {
    const result = parsePositionEvent(value);
    expect(result.ok).toBe(false);
  });

  it("names every problem", () => {
    const result = parsePositionEvent({ ...valid, lat: 100, source: "" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("lat: must be at most 90");
      expect(result.error).toContain("source:");
    }
  });
});

describe("spec/position-event.v1.schema.json", () => {
  it("agrees with the TypeScript validator on every case", () => {
    const cases: unknown[] = [valid, minimal, ...invalid.map(([, v]) => v)];
    for (const value of cases) {
      const clean = JSON.parse(JSON.stringify(value ?? null)) as unknown;
      expect({ value: clean, ok: validate(clean) }).toEqual({
        value: clean,
        ok: parsePositionEvent(clean).ok,
      });
    }
  });
});

describe("encoding", () => {
  it("round-trips through UTF-8 JSON and keys by asset", () => {
    expect(decodePositionEvent(encodePositionEvent(valid))).toEqual({ ok: true, event: valid });
    expect(decodePositionEvent(Buffer.from("{not json")).ok).toBe(false);
    expect(decodePositionEvent(null).ok).toBe(false);
    expect(assetKey(valid)).toBe("opensky:a4b2c1");
  });
});
