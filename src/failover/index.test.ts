import { describe, expect, it } from "vitest";

import {
  AllEndpointsFailed,
  changedFields,
  compareVersions,
  mergeFieldVersions,
  newestVersion,
  supersedes,
  EndpointPool,
  httpHealthCheck,
  mirrorMaker2Properties,
  mirroredTopic,
  parseEndpoints,
  regionalTopics,
  sourceRegionOf,
  withFailover,
  type Endpoint,
} from "./index.js";

const eps: Endpoint[] = [
  { name: "a", url: "https://a.example:8080" },
  { name: "b", url: "https://b.example:8080" },
  { name: "c", url: "https://c.example:8080" },
];

/** A pool whose health checks answer from a set of names that are up. */
function harness(opts: { failback?: boolean } = {}) {
  const up = new Set(["a", "b", "c"]);
  let t = 0;
  const pool = new EndpointPool(eps, {
    check: async (e) => up.has(e.name),
    now: () => t,
    failAfter: 2,
    recoverAfter: 3,
    ...opts,
  });
  return { up, pool, tick: (ms: number) => (t += ms) };
}

describe("EndpointPool", () => {
  it("prefers the first endpoint and orders by priority", () => {
    const pool = new EndpointPool(
      [
        { name: "low", url: "http://l", priority: 5 },
        { name: "high", url: "http://h", priority: 1 },
        { name: "mid", url: "http://m", priority: 1 },
      ],
      { check: async () => true },
    );
    expect(pool.current().name).toBe("high");
    expect(pool.ordered().map((e) => e.name)).toEqual(["high", "mid", "low"]);
  });

  it("fails over after failAfter failed checks, not before", async () => {
    const { up, pool } = harness();
    up.delete("a");
    await pool.checkAll();
    expect(pool.current().name).toBe("a");
    await pool.checkAll();
    expect(pool.current().name).toBe("b");
    expect(pool.switches).toMatchObject([
      { from: { name: "a" }, to: { name: "b" }, reason: "failover" },
    ]);
    expect(pool.status().find((s) => s.name === "a")).toMatchObject({
      healthy: false,
      lastError: "health check failed",
    });
  });

  it("fails over at once when a request fails", () => {
    const { pool } = harness();
    pool.markFailed(pool.current(), new Error("ECONNREFUSED"));
    expect(pool.current().name).toBe("b");
    expect(pool.switches[0]!.detail).toContain("ECONNREFUSED");
  });

  it("fails back only after recoverAfter passing checks", async () => {
    const { pool, tick } = harness();
    pool.markFailed(pool.current());
    tick(100);
    await pool.checkAll();
    await pool.checkAll();
    expect(pool.current().name).toBe("b");
    await pool.checkAll();
    expect(pool.current().name).toBe("a");
    expect(pool.switches.map((s) => s.reason)).toEqual(["failover", "failback"]);
  });

  it("stays put after recovery when failback is off", async () => {
    const { pool } = harness({ failback: false });
    pool.markFailed(pool.current());
    for (let i = 0; i < 5; i++) await pool.checkAll();
    expect(pool.current().name).toBe("b");
    expect(pool.status().every((s) => s.healthy)).toBe(true);
  });

  it("keeps the last endpoint when everything is down, and lists all of them to try", async () => {
    const { up, pool } = harness();
    up.clear();
    await pool.checkAll();
    await pool.checkAll();
    expect(pool.current().name).toBe("a");
    expect(pool.ordered().map((e) => e.name)).toEqual(["a", "b", "c"]);
  });

  it("counts a slow check as failed", async () => {
    const pool = new EndpointPool(eps.slice(0, 2), {
      check: (e, signal) =>
        e.name === "a"
          ? new Promise((resolve) => signal.addEventListener("abort", () => resolve(true)))
          : Promise.resolve(true),
      timeoutMs: 20,
      failAfter: 1,
    });
    await pool.checkAll();
    expect(pool.current().name).toBe("b");
    expect(pool.status()[0]!.lastError).toContain("timed out");
  });

  it("refuses an empty list and duplicate names", () => {
    expect(() => new EndpointPool([], { check: async () => true })).toThrow();
    expect(() => new EndpointPool([eps[0]!, eps[0]!], { check: async () => true })).toThrow(
      /unique/,
    );
  });
});

describe("withFailover", () => {
  it("moves down the list and marks failed endpoints down", async () => {
    const { pool } = harness();
    const seen: string[] = [];
    const r = await withFailover(pool, async (e) => {
      seen.push(e.name);
      if (e.name !== "c") throw new Error(`${e.name} refused`);
      return 42;
    });
    expect(r).toMatchObject({ endpoint: { name: "c" }, result: 42 });
    expect(seen).toEqual(["a", "b", "c"]);
    expect(pool.current().name).toBe("c");
  });

  it("rethrows errors that are not the endpoint's fault", async () => {
    const { pool } = harness();
    await expect(
      withFailover(
        pool,
        async () => {
          throw new TypeError("bad input");
        },
        (e) => !(e instanceof TypeError),
      ),
    ).rejects.toThrow(TypeError);
    expect(pool.current().name).toBe("a");
  });

  it("throws AllEndpointsFailed with every error", async () => {
    const { pool } = harness();
    const err = await withFailover(pool, async (e) => {
      throw new Error(e.name);
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AllEndpointsFailed);
    expect((err as AllEndpointsFailed).errors.map(String)).toEqual([
      "Error: a",
      "Error: b",
      "Error: c",
    ]);
  });
});

describe("httpHealthCheck and parseEndpoints", () => {
  it("passes on 2xx at the path", async () => {
    const urls: string[] = [];
    const fake = (async (u: URL) => {
      urls.push(String(u));
      return new Response("ok", { status: u.hostname === "a.example" ? 200 : 503 });
    }) as unknown as typeof fetch;
    const check = httpHealthCheck("/readyz", fake);
    const ac = new AbortController();
    expect(await check(eps[0]!, ac.signal)).toBe(true);
    expect(await check(eps[1]!, ac.signal)).toBe(false);
    expect(urls[0]).toBe("https://a.example:8080/readyz");
  });

  it("parses named and bare urls in priority order", () => {
    expect(parseEndpoints("eu=https://eu:8080/v1/telemetry, us=https://us:8080")).toEqual([
      { name: "eu", url: "https://eu:8080/v1/telemetry", priority: 0 },
      { name: "us", url: "https://us:8080", priority: 1 },
    ]);
    expect(parseEndpoints("http://x:1,http://y:2").map((e) => e.name)).toEqual(["r1", "r2"]);
    expect(() => parseEndpoints("a=not a url")).toThrow();
  });
});

describe("MirrorMaker 2", () => {
  it("names copies and the topics a region reads", () => {
    expect(mirroredTopic("a", "telemetry.raw")).toBe("a.telemetry.raw");
    expect(regionalTopics("telemetry.raw", "b", ["a", "b", "c"])).toEqual([
      "telemetry.raw",
      "a.telemetry.raw",
      "c.telemetry.raw",
    ]);
    expect(sourceRegionOf("telemetry.raw", "telemetry.raw", "b")).toBe("b");
    expect(sourceRegionOf("c.telemetry.raw", "telemetry.raw", "b")).toBe("c");
    expect(() => sourceRegionOf("alerts", "telemetry.raw", "b")).toThrow();
  });

  it("writes every flow between regions for the exact topic names", () => {
    const props = mirrorMaker2Properties({
      clusters: { a: "ra:9092", b: "rb:9092", c: "rc:9092" },
      topics: ["telemetry.raw"],
      replicationFactor: 1,
      extra: { "tasks.max": 2 },
    });
    expect(props).toContain("clusters = a, b, c");
    expect(props).toContain("b.bootstrap.servers = rb:9092");
    const flows = props.match(/^\S+->\S+\.enabled = true$/gm);
    expect(flows).toHaveLength(6);
    expect(props).toContain("c->a.topics = telemetry\\.raw");
    expect(props).toContain("replication.factor = 1");
    expect(props.trimEnd().endsWith("tasks.max = 2")).toBe(true);
  });

  it("refuses one region, bad names and no topics", () => {
    expect(() => mirrorMaker2Properties({ clusters: { a: "x" }, topics: ["t"] })).toThrow(
      /two regions/,
    );
    expect(() => mirrorMaker2Properties({ clusters: { A: "x", b: "y" }, topics: ["t"] })).toThrow(
      /region name/,
    );
    expect(() => mirrorMaker2Properties({ clusters: { a: "x", b: "y" }, topics: [] })).toThrow(
      /topic/,
    );
  });
});

describe("last-writer-wins versions", () => {
  it("orders by time, then by region name, the same in every region", () => {
    const a = { at: "2026-12-30T10:00:00.000Z", origin: "eu" };
    const b = { at: "2026-12-30T10:00:00.001Z", origin: "ap" };
    expect(compareVersions(a, b)).toBeLessThan(0);
    expect(supersedes(b, a)).toBe(true);
    expect(supersedes(a, b)).toBe(false);
    const tie = { at: Date.parse(a.at), origin: "us" };
    expect(compareVersions(tie, a)).toBeGreaterThan(0);
    expect(compareVersions(a, { at: new Date(a.at), origin: "eu" })).toBe(0);
    expect(supersedes(a, { ...a })).toBe(false);
    expect(supersedes(a, null)).toBe(true);
    expect(() => compareVersions({ at: "yesterday", origin: "eu" }, a)).toThrow(/not a time/);
  });
});

describe("field-level last writer wins", () => {
  const v = (at: number, origin: string) => ({ at, origin });

  it("takes only the fields the incoming copy changed more recently", () => {
    // Both regions start from the record created in a at t=100; a renames at 200
    // while b switches it off at 210.
    const created = { name: v(100, "a"), active: v(100, "a"), polygon: v(100, "a") };
    const inA = { ...created, name: v(200, "a") };
    const inB = { ...created, active: v(210, "b") };
    const atB = mergeFieldVersions(inB, inA);
    expect(atB.take).toEqual(["name"]);
    const atA = mergeFieldVersions(inA, inB);
    expect(atA.take).toEqual(["active"]);
    // Whatever the order, both end with the same versions.
    expect(atA.versions).toEqual(atB.versions);
    expect(newestVersion(atA.versions)).toEqual(v(210, "b"));
  });

  it("settles the same field changed at once by the larger region name", () => {
    expect(mergeFieldVersions({ name: v(5, "a") }, { name: v(5, "b") }).take).toEqual(["name"]);
    expect(mergeFieldVersions({ name: v(5, "b") }, { name: v(5, "a") }).take).toEqual([]);
  });

  it("compares a field this side never versioned with the record's version, and never takes an unversioned incoming field", () => {
    const local = {}; // a record written before fields had versions, last changed at 50
    const r = mergeFieldVersions(local, { name: v(60, "a"), rules: v(40, "a") }, v(50, "b"));
    expect(r.take).toEqual(["name"]);
    expect(r.versions).toEqual({ name: v(60, "a") });
    expect(mergeFieldVersions({}, { name: v(1, "a") }).take).toEqual(["name"]);
    expect(newestVersion({})).toBeNull();
  });

  it("lists changed fields, comparing nested values by content", () => {
    expect(
      changedFields(
        { name: "Depot", polygon: { c: [[1, 2]] }, active: true, gone: 1 },
        { name: "Depot", polygon: { c: [[1, 3]] }, active: true, added: 2 },
      ),
    ).toEqual(["added", "gone", "polygon"]);
    expect(changedFields({ a: { x: 1 } }, { a: { x: 1 } })).toEqual([]);
  });
});
