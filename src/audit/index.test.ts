import { describe, expect, it } from "vitest";

import {
  auditHash,
  canonicalJson,
  chainAuditRecord,
  verifyAuditChain,
  type ChainedAuditRow,
} from "./index.js";

async function chain(records: Record<string, unknown>[]): Promise<ChainedAuditRow[]> {
  const rows: ChainedAuditRow[] = [];
  for (const record of records)
    rows.push(await chainAuditRecord(rows.at(-1)?.hash ?? null, record));
  return rows;
}

const records = [
  {
    action: "view_entity",
    actor: "analyst-1",
    resource: "a1",
    ts: new Date("2026-12-23T00:00:00Z"),
  },
  { action: "create_geofence", actor: "operator-1", resource: "g1", outcome: "ok" },
  { action: "ack_alert", actor: "operator-1", resource: "x9", outcome: "ok" },
];

describe("canonicalJson", () => {
  it("ignores field order and undefined fields, and fixes Dates and bigints", () => {
    expect(canonicalJson({ b: 1, a: { d: undefined, c: [1n, new Date(0)] } })).toBe(
      '{"a":{"c":["1","1970-01-01T00:00:00.000Z"]},"b":1}',
    );
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
  });

  it("refuses values JSON can't hold faithfully", () => {
    expect(() => canonicalJson({ n: Number.NaN })).toThrow(TypeError);
    expect(() => canonicalJson({ f: () => 1 })).toThrow(TypeError);
  });
});

describe("auditHash", () => {
  it("is sha256 hex over the previous hash and the canonical record", async () => {
    // printf '\n{"a":1}' | sha256sum
    const h = await auditHash(null, { a: 1 });
    expect(h).toBe("7395dc66860499cb2b8970e17094ec53ed1ff54e7067ad619f884917096166b0");
    expect(await auditHash("x", { a: 1 })).not.toBe(h);
  });
});

describe("verifyAuditChain", () => {
  it("accepts an untouched chain", async () => {
    expect(await verifyAuditChain(await chain(records))).toEqual({ ok: true, count: 3 });
    expect(await verifyAuditChain([])).toEqual({ ok: true, count: 0 });
  });

  it("catches an altered row", async () => {
    const rows = await chain(records);
    rows[1] = { ...rows[1]!, record: { ...rows[1]!.record, outcome: "denied" } };
    expect(await verifyAuditChain(rows)).toEqual({ ok: false, index: 1, reason: "hash_mismatch" });
  });

  it("catches a removed row", async () => {
    const rows = await chain(records);
    rows.splice(1, 1);
    expect(await verifyAuditChain(rows)).toEqual({ ok: false, index: 1, reason: "broken_link" });
  });

  it("catches a forged first row", async () => {
    const rows = await chain(records);
    expect(await verifyAuditChain(rows.slice(1))).toEqual({
      ok: false,
      index: 0,
      reason: "genesis",
    });
  });

  it("checks a slice from the middle against its anchor", async () => {
    const rows = await chain(records);
    expect(await verifyAuditChain(rows.slice(1), rows[0]!.hash)).toEqual({ ok: true, count: 2 });
  });
});
