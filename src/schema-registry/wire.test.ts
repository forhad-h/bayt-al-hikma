import { describe, expect, it } from "vitest";

import { frameProtobuf, frameSchemaless, isFramed, unframeProtobuf } from "./wire.js";

const payload = new Uint8Array([10, 3, 97, 98, 99]);

describe("Confluent wire format", () => {
  it("frames the first message with the single index byte 0", () => {
    const framed = frameProtobuf(258, payload);
    expect([...framed.subarray(0, 6)]).toEqual([0, 0, 0, 1, 2, 0]);
    expect(unframeProtobuf(framed)).toEqual({ schemaId: 258, messageIndexes: [0], payload });
  });

  it("round-trips nested message indexes and large ids", () => {
    const framed = frameProtobuf(0x7fffffff, payload, [1, 0, 300]);
    expect(unframeProtobuf(framed)).toEqual({
      schemaId: 0x7fffffff,
      messageIndexes: [1, 0, 300],
      payload,
    });
  });

  it("frames schemaless payloads with the 5-byte header", () => {
    expect([...frameSchemaless(7, payload)]).toEqual([0, 0, 0, 0, 7, ...payload]);
  });

  it("tells framed bytes from JSON", () => {
    expect(isFramed(frameProtobuf(1, payload))).toBe(true);
    expect(isFramed(new TextEncoder().encode('{"a":1}'))).toBe(false);
    expect(isFramed(new Uint8Array([0, 0]))).toBe(false);
    expect(isFramed(null)).toBe(false);
  });

  it("rejects bad input", () => {
    expect(() => frameProtobuf(-1, payload)).toThrow(RangeError);
    expect(() => unframeProtobuf(new Uint8Array([123, 0, 0, 0, 0]))).toThrow();
    expect(() => unframeProtobuf(new Uint8Array([0, 0, 0, 0, 1]))).toThrow(/truncated/);
  });
});
