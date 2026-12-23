import { describe, expect, it } from "vitest";

import type { PositionEvent } from "../contracts/position.js";
import { decodePositionEventV2, encodePositionEventV2 } from "../contracts/position-v2.js";
import { decodePositionEvent, encodePositionEvent } from "../contracts/position.js";
import {
  canonicalPositionBytes,
  generateSigningKeyPair,
  importSigningKey,
  importVerifyKey,
  signPositionEvent,
  verifyPositionEvent,
} from "./index.js";

const fix: PositionEvent = {
  schema_version: 1,
  event_id: "edge:van-0001:42",
  source: "fleet-http",
  external_id: "van-0001",
  asset_type: "vehicle",
  callsign: null,
  ts: "2026-12-23T12:00:00+02:00",
  lat: 47.3769,
  lon: 8.5417,
  speed_mps: 12.5,
  heading_deg: 0,
  asset_metadata: { z: 1, a: { y: 2, b: 3 } },
};

describe("position event signing", () => {
  it("signs and verifies, and the signature survives v1 JSON and v2 Protobuf", async () => {
    const pair = await generateSigningKeyPair();
    const signed = await signPositionEvent(fix, await importSigningKey(pair.privateKey));
    expect(signed.signature).toMatch(/^ed25519:[A-Za-z0-9+/]{86}==$/);
    const key = await importVerifyKey(pair.publicKey);
    expect(await verifyPositionEvent(signed, key)).toBe(true);

    const v1 = decodePositionEvent(encodePositionEvent(signed));
    const v2 = decodePositionEventV2(encodePositionEventV2(signed));
    expect(v1.ok && (await verifyPositionEvent(v1.event, key))).toBe(true);
    expect(v2.ok && (await verifyPositionEvent(v2.event, key))).toBe(true);
  });

  it("fails on any change, another key, or no signature", async () => {
    const pair = await generateSigningKeyPair();
    const other = await generateSigningKeyPair();
    const signed = await signPositionEvent(fix, await importSigningKey(pair.privateKey));
    const key = await importVerifyKey(pair.publicKey);
    expect(await verifyPositionEvent({ ...signed, lat: 47.377 }, key)).toBe(false);
    expect(await verifyPositionEvent({ ...signed, external_id: "van-0002" }, key)).toBe(false);
    expect(await verifyPositionEvent(signed, await importVerifyKey(other.publicKey))).toBe(false);
    expect(await verifyPositionEvent(fix, key)).toBe(false);
    expect(await verifyPositionEvent({ ...signed, signature: "ed25519:!!" }, key)).toBe(false);
    expect(await verifyPositionEvent({ ...signed, signature: "rsa:abc" }, key)).toBe(false);
  });

  it("canonicalises time, nulls and key order", () => {
    const text = new TextDecoder().decode(canonicalPositionBytes(fix));
    expect(text).toBe(
      '{"asset_metadata":{"a":{"b":3,"y":2},"z":1},"asset_type":"vehicle","event_id":"edge:van-0001:42","external_id":"van-0001","heading_deg":0,"lat":47.3769,"lon":8.5417,"source":"fleet-http","speed_mps":12.5,"ts":"2026-12-23T10:00:00.000Z"}',
    );
  });

  it("rejects a public key of the wrong length", async () => {
    await expect(importVerifyKey(btoa("short"))).rejects.toThrow("32 bytes");
  });
});
