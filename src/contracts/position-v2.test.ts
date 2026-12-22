import { readFileSync } from "node:fs";

import protobuf from "protobufjs";
import { describe, expect, it } from "vitest";

import { encodePositionEvent, type PositionEvent } from "./position.js";
import {
  decodePositionEventV2,
  encodePositionEventV2,
  POSITION_EVENT_V2_MESSAGE,
  POSITION_EVENT_V2_PROTO,
} from "./position-v2.js";

const full: PositionEvent = {
  schema_version: 1,
  event_id: "opensky:a4b2c1:1797595199",
  source: "opensky",
  external_id: "a4b2c1",
  asset_type: "aircraft",
  callsign: "DAL1234",
  ts: "2026-12-18T11:59:59.250Z",
  lat: 40.6413,
  lon: -73.7781,
  speed_mps: 231.5,
  heading_deg: 0,
  altitude_m: 10668,
  accuracy_m: 5,
  battery_pct: 87,
  signature: "ed25519:abc",
  asset_metadata: { origin_country: "United States", squawk: 1200 },
};

const minimal: PositionEvent = {
  schema_version: 1,
  event_id: "sim:van-1:1",
  source: "sim",
  external_id: "van-1",
  asset_type: "vehicle",
  ts: "2026-12-18T12:00:00.000Z",
  lat: 0,
  lon: 0,
};

describe("position event v2 (Protobuf)", () => {
  it("embeds the spec file verbatim", () => {
    const spec = readFileSync(
      new URL("../../spec/position-event.v2.proto", import.meta.url),
      "utf8",
    );
    expect(POSITION_EVENT_V2_PROTO).toBe(spec);
  });

  it("round-trips every field, zero values included", () => {
    expect(decodePositionEventV2(encodePositionEventV2(full))).toEqual({ ok: true, event: full });
    expect(decodePositionEventV2(encodePositionEventV2(minimal))).toEqual({
      ok: true,
      event: minimal,
    });
  });

  it("normalises the timestamp to UTC with milliseconds and drops nulls", () => {
    const r = decodePositionEventV2(
      encodePositionEventV2({
        ...minimal,
        ts: "2026-12-18T14:00:00+02:00",
        callsign: null,
        speed_mps: null,
      }),
    );
    expect(r).toEqual({ ok: true, event: minimal });
  });

  it("keeps every asset type", () => {
    for (const asset_type of ["vehicle", "aircraft", "vessel", "person", "other"] as const) {
      const r = decodePositionEventV2(encodePositionEventV2({ ...minimal, asset_type }));
      expect(r.ok && r.event.asset_type).toBe(asset_type);
    }
  });

  it("is smaller than the JSON encoding", () => {
    expect(encodePositionEventV2(full).length).toBeLessThan(encodePositionEvent(full).length / 2);
  });

  it("validates what it decodes", () => {
    const bad = decodePositionEventV2(encodePositionEventV2({ ...minimal, lat: 91 }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain("lat");
    // An unset asset type (0) and timestamp are rejected, not defaulted.
    const Message = protobuf
      .parse(POSITION_EVENT_V2_PROTO, { keepCase: true })
      .root.lookupType(POSITION_EVENT_V2_MESSAGE);
    const empty = decodePositionEventV2(
      Message.encode(
        Message.fromObject({ event_id: "x", source: "sim", external_id: "y" }),
      ).finish(),
    );
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.error).toContain("asset_type");
      expect(empty.error).toContain("ts");
    }
  });

  it("reports undecodable bytes", () => {
    expect(decodePositionEventV2(null).ok).toBe(false);
    expect(decodePositionEventV2(new Uint8Array([0xff, 0xff, 0xff])).ok).toBe(false);
  });
});
