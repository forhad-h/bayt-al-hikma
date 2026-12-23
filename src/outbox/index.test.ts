import { describe, expect, it } from "vitest";

import {
  OutboxRelay,
  compressIds,
  decodeMarker,
  encodeMarker,
  expandIds,
  type OutboxRecord,
  type OutboxSink,
  type OutboxStore,
  type RelayMarker,
} from "./index.js";

/** An in-memory store and a broker whose transactions either commit whole or not at all. */
function harness() {
  const rows: (OutboxRecord & { published: boolean })[] = [];
  let next = 1;
  const add = (n: number) => {
    for (let i = 0; i < n; i++) {
      const id = String(next++);
      rows.push({
        id,
        topic: "t",
        key: `k${id}`,
        payload: `p${id}`,
        headers: {},
        published: false,
      });
    }
  };
  const store: OutboxStore = {
    async pending(limit) {
      return rows
        .filter((r) => !r.published)
        .slice(0, limit)
        .map(({ published: _, ...r }) => r);
    },
    async markPublished(ids) {
      const set = new Set(ids);
      for (const r of rows) if (set.has(r.id)) r.published = true;
    },
  };
  const delivered: string[] = [];
  const markers: RelayMarker[] = [];
  let failCommit = false;
  const sink: OutboxSink = {
    async publish(records, marker) {
      if (failCommit) throw new Error("broker down");
      delivered.push(...records.map((r) => r.payload));
      markers.push(decodeMarker(encodeMarker(marker)));
    },
    async lastMarker() {
      return markers.at(-1) ?? null;
    },
  };
  return { add, store, sink, delivered, setFail: (v: boolean) => (failCommit = v) };
}

describe("OutboxRelay", () => {
  it("publishes pending rows in id order, in batches", async () => {
    const h = harness();
    h.add(5);
    const relay = new OutboxRelay(h.store, h.sink, { batchSize: 2 });
    expect(await relay.runOnce()).toBe(2);
    expect(await relay.runOnce()).toBe(2);
    expect(await relay.runOnce()).toBe(1);
    expect(await relay.runOnce()).toBe(0);
    expect(h.delivered).toEqual(["p1", "p2", "p3", "p4", "p5"]);
    expect(relay.stats).toEqual({ batches: 3, published: 5, recovered: 0 });
  });

  it("does not resend a batch committed just before a crash", async () => {
    const h = harness();
    h.add(4);
    const crashing = new OutboxRelay(h.store, h.sink, {
      batchSize: 3,
      hooks: {
        afterPublish: () => {
          throw new Error("crash after commit");
        },
      },
    });
    await expect(crashing.runOnce()).rejects.toThrow("crash after commit");
    const restarted = new OutboxRelay(h.store, h.sink, { batchSize: 3 });
    expect(await restarted.recover()).toBe(3);
    while ((await restarted.runOnce()) > 0);
    expect(h.delivered).toEqual(["p1", "p2", "p3", "p4"]);
  });

  it("resends a batch whose commit failed", async () => {
    const h = harness();
    h.add(2);
    const relay = new OutboxRelay(h.store, h.sink);
    h.setFail(true);
    await expect(relay.runOnce()).rejects.toThrow("broker down");
    h.setFail(false);
    await relay.recover();
    expect(await relay.runOnce()).toBe(2);
    expect(h.delivered).toEqual(["p1", "p2"]);
  });

  it("stops when the signal aborts", async () => {
    const h = harness();
    h.add(3);
    const ac = new AbortController();
    const relay = new OutboxRelay(h.store, h.sink, { batchSize: 1 });
    const done = relay.run(ac.signal, 5);
    await new Promise((r) => setTimeout(r, 50));
    ac.abort();
    await done;
    expect(h.delivered).toEqual(["p1", "p2", "p3"]);
  });

  it("rejects a bad batch size", () => {
    const h = harness();
    expect(() => new OutboxRelay(h.store, h.sink, { batchSize: 0 })).toThrow(RangeError);
  });
});

describe("marker encoding", () => {
  it("packs consecutive ids into ranges and back", () => {
    expect(compressIds(["5", "1", "2", "3", "7", "8"])).toBe("1-3,5,7-8");
    expect(expandIds("1-3,5,7-8")).toEqual(["1", "2", "3", "5", "7", "8"]);
    expect(expandIds("")).toEqual([]);
    const big = ["9007199254740993", "9007199254740994"];
    expect(expandIds(compressIds(big))).toEqual(big);
  });

  it("refuses malformed input", () => {
    expect(() => compressIds(["x"])).toThrow(TypeError);
    expect(() => expandIds("3-1")).toThrow(RangeError);
    expect(() => expandIds("a")).toThrow(TypeError);
    expect(() => decodeMarker('{"ids":[1]}')).toThrow(TypeError);
  });
});
