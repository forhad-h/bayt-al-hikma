import * as A from "@automerge/automerge";
import { describe, expect, it } from "vitest";

import {
  LamportClock,
  changesSince,
  decodeChanges,
  encodeChanges,
  mergeChanges,
  replayOrders,
  stableJson,
} from "./index.js";

type Asset = {
  status?: string;
  notes?: string[];
  odometer_km?: number;
};

describe("LamportClock", () => {
  it("ticks and jumps past what it sees", () => {
    const c = new LamportClock();
    expect(c.tick()).toBe(1);
    expect(c.observe(10)).toBe(11);
    expect(c.observe(3)).toBe(12);
    expect(() => c.observe(-1)).toThrow(RangeError);
  });
});

describe("change exchange", () => {
  it("sends only what the other side lacks, and both converge", () => {
    let server = A.from<Asset>({ status: "idle", notes: [] });
    let edge = A.load<Asset>(A.save(server));
    const synced = A.getHeads(edge);

    // Offline: the edge and the dispatcher both change the asset.
    edge = A.change(edge, (d) => {
      d.status = "en_route";
      d.notes!.push("left depot");
    });
    server = A.change(server, (d) => {
      d.odometer_km = 1200;
    });

    const up = changesSince(edge, synced);
    expect(up).toHaveLength(1);
    server = mergeChanges(server, decodeChanges(encodeChanges(up)));
    const down = changesSince(server, A.getHeads(edge));
    expect(down).toHaveLength(1);
    edge = mergeChanges(edge, down);
    expect(A.toJS(edge)).toEqual(A.toJS(server));
    expect(A.toJS(edge)).toEqual({ status: "en_route", notes: ["left depot"], odometer_km: 1200 });
  });

  it("falls back to every change for unknown heads", () => {
    const doc = A.change(A.init<Asset>(), (d) => {
      d.status = "x";
    });
    expect(changesSince(doc, ["00".repeat(32)])).toHaveLength(1);
    expect(changesSince(doc, null)).toHaveLength(1);
  });

  it("rejects non-base64 changes", () => {
    expect(() => decodeChanges(["not base64!"])).toThrow(TypeError);
  });
});

describe("replayOrders", () => {
  it("reaches one state whatever the merge order, conflicts included", () => {
    const base = A.from<Asset>({ status: "idle", notes: [] });
    const edit = (f: (d: Asset) => void) => A.getChanges(base, A.change(A.clone(base), f));
    const sets = [
      edit((d) => {
        d.status = "en_route";
        d.notes!.push("a");
      }),
      edit((d) => {
        d.status = "stopped"; // conflicts with the first
        d.notes!.push("b");
      }),
      edit((d) => {
        d.odometer_km = 7;
      }),
    ];
    const r = replayOrders(sets, { base: A.save(base) });
    expect(r.orders).toHaveLength(6);
    expect(r.converged).toBe(true);
    const final = JSON.parse(r.final) as Asset;
    expect(["en_route", "stopped"]).toContain(final.status);
    expect([...final.notes!].sort()).toEqual(["a", "b"]);
    expect(final.odometer_km).toBe(7);
  });

  it("caps the number of orders", () => {
    expect(replayOrders([[], [], [], []], { maxOrders: 5 }).orders).toHaveLength(5);
  });

  it("prints keys in a stable order", () => {
    expect(stableJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });
});
