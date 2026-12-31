import { describe, expect, it } from "vitest";

import { SchemaRegistryClient } from "./client.js";
import { copySchemas } from "./copy.js";
import { historiesDiverge, mergeHistories, settlingSubject } from "./settle.js";

describe("mergeHistories", () => {
  it("keeps the shared start, then every version added apart, ordered by id", () => {
    expect(mergeHistories([1, 2], [1, 1_000_001])).toEqual([1, 2, 1_000_001]);
    expect(mergeHistories([1, 1_000_001], [1, 2])).toEqual([1, 2, 1_000_001]);
    // A takeover before the split stays where it was in the shared start.
    expect(mergeHistories([1, 1_000_001, 3, 4], [1, 1_000_001, 1_000_002])).toEqual([
      1, 1_000_001, 3, 4, 1_000_002,
    ]);
  });

  it("agrees whatever the order the regions merge in", () => {
    const a = [1, 2];
    const b = [1, 1_000_001];
    const c = [1, 2_000_001, 2_000_002];
    const once = mergeHistories(mergeHistories(a, b), c);
    expect(once).toEqual([1, 2, 1_000_001, 2_000_001, 2_000_002]);
    expect(mergeHistories(mergeHistories(c, a), b)).toEqual(once);
    expect(mergeHistories(b, mergeHistories(c, a))).toEqual(once);
    expect(mergeHistories(once, a)).toEqual(once);
  });

  it("tells a history that only grew from one that diverged", () => {
    expect(historiesDiverge([1, 2], [1, 2, 3])).toBe(false);
    expect(historiesDiverge([1, 2], [1, 1_000_001])).toBe(true);
  });
});

/**
 * An in-memory registry that behaves as Redpanda's does where settling depends on
 * it: one id per schema across subjects (a plain register of a schema held
 * elsewhere gets its id), a new id is the highest plus one, an explicit id the
 * registry already holds is refused, an explicit version alone keeps the schema's
 * id, and an id no version refers to any more is gone.
 */
function redpandaLike() {
  type V = { id: number; version: number; schema: string; schemaType: string; deleted?: boolean };
  const subjects = new Map<string, V[]>();
  const config = new Map<string, string>();
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const live = () => [...subjects.values()].flat().filter((v) => !v.deleted);
  const byText = (schema: string) => live().find((v) => v.schema === schema);
  const impl = (async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname);
    const method = init.method ?? "GET";
    const body = init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
    let m: RegExpMatchArray | null;
    if (path === "/subjects")
      return json(
        200,
        [...subjects.keys()].filter((s) => subjects.get(s)!.some((v) => !v.deleted)),
      );
    if ((m = path.match(/^\/schemas\/ids\/(\d+)$/))) {
      const v = live().find((x) => x.id === Number(m![1]));
      return v
        ? json(200, { schema: v.schema, schemaType: v.schemaType })
        : json(404, { error_code: 40403 });
    }
    if ((m = path.match(/^\/subjects\/([^/]+)\/versions$/))) {
      const all = subjects.get(m[1]!) ?? [];
      const vs = all.filter((v) => !v.deleted);
      if (method === "GET")
        return vs.length
          ? json(
              200,
              vs.map((v) => v.version),
            )
          : json(404, { error_code: 40401 });
      const schema = body.schema as string;
      const same = vs.find((v) => v.schema === schema);
      if (same) return json(200, { id: same.id });
      const elsewhere = byText(schema);
      let id: number;
      if (body.id !== undefined) {
        if (live().some((v) => v.id === body.id))
          return json(422, {
            error_code: 42207,
            message: `Overwrite new schema with id ${body.id} is not permitted.`,
          });
        id = body.id as number;
      } else id = elsewhere?.id ?? Math.max(0, ...live().map((v) => v.id)) + 1;
      const version =
        (body.version as number | undefined) ?? Math.max(0, ...vs.map((v) => v.version)) + 1;
      all.push({ id, version, schema, schemaType: (body.schemaType as string) ?? "AVRO" });
      subjects.set(m[1]!, all);
      return json(200, { id });
    }
    if ((m = path.match(/^\/subjects\/([^/]+)\/versions\/(\d+|latest)$/))) {
      const all = subjects.get(m[1]!) ?? [];
      if (method === "DELETE") {
        const permanent = u.searchParams.get("permanent") === "true";
        const v = all.find((x) => x.version === Number(m![2]));
        if (!v || (v.deleted && !permanent) || (!v.deleted && permanent))
          return json(404, { error_code: 40402 });
        if (permanent) all.splice(all.indexOf(v), 1);
        else v.deleted = true;
        return json(200, v.version);
      }
      const vs = all.filter((v) => !v.deleted);
      const v = m[2] === "latest" ? vs.at(-1) : vs.find((x) => x.version === Number(m![2]));
      return v ? json(200, { subject: m[1], ...v }) : json(404, { error_code: 40402 });
    }
    if ((m = path.match(/^\/subjects\/([^/]+)$/)) && method === "DELETE") {
      const all = subjects.get(m[1]!) ?? [];
      if (u.searchParams.get("permanent") === "true") subjects.delete(m[1]!);
      else all.forEach((v) => (v.deleted = true));
      return json(
        200,
        all.map((v) => v.version),
      );
    }
    if ((m = path.match(/^\/config\/([^/]+)$/))) {
      if (method === "PUT") {
        config.set(m[1]!, body.compatibility as string);
        return json(200, body);
      }
      if (method === "DELETE")
        return config.delete(m[1]!) ? json(200, {}) : json(404, { error_code: 40408 });
      const level = config.get(m[1]!);
      return level ? json(200, { compatibilityLevel: level }) : json(404, { error_code: 40408 });
    }
    return json(404, { message: `no route ${method} ${path}` });
  }) as unknown as typeof fetch;
  const client = new SchemaRegistryClient({ url: "http://sr", fetch: impl });
  const history = (subject: string) =>
    (subjects.get(subject) ?? [])
      .filter((v) => !v.deleted)
      .sort((a, b) => a.version - b.version)
      .map((v) => [v.version, v.id]);
  return { client, subjects, config, history };
}

describe("copySchemas with settle", () => {
  it("brings two regions that registered apart to one history, every schema keeping its id", async () => {
    const a = redpandaLike();
    const b = redpandaLike();
    const s = "telemetry.raw-value";
    for (const r of [a, b]) {
      await r.client.setCompatibility(s, "BACKWARD");
      await r.client.importVersion(s, { schema: "v1", schemaType: "PROTOBUF", id: 1, version: 1 });
    }
    // Cut off from each other, each registers a version 2 from its own id block.
    await a.client.importVersion(s, {
      schema: "from a",
      schemaType: "PROTOBUF",
      id: 2,
      version: 2,
    });
    await b.client.importVersion(s, {
      schema: "from b",
      schemaType: "PROTOBUF",
      id: 1_000_001,
      version: 2,
    });

    // Without settle, a conflict.
    expect((await copySchemas(b.client, a.client)).conflicts).toHaveLength(1);

    const intoA = await copySchemas(b.client, a.client, { settle: true });
    expect(intoA.settled).toEqual([{ subject: s, before: [1, 2], after: [1, 2, 1_000_001] }]);
    expect(intoA.conflicts).toEqual([]);
    const intoB = await copySchemas(a.client, b.client, { settle: true });
    expect(intoB.settled).toEqual([
      { subject: s, before: [1, 1_000_001], after: [1, 2, 1_000_001] },
    ]);

    for (const r of [a, b]) {
      expect(r.history(s)).toEqual([
        [1, 1],
        [2, 2],
        [3, 1_000_001],
      ]);
      expect((await r.client.getSchemaById(1_000_001)).schema).toBe("from b");
      expect((await r.client.getSchemaById(2)).schema).toBe("from a");
      expect(r.config.get(s)).toBe("BACKWARD");
      expect(r.subjects.has(settlingSubject(s))).toBe(false);
    }
    expect(await copySchemas(a.client, b.client, { settle: true })).toMatchObject({
      settled: [],
      conflicts: [],
      unchanged: 3,
    });
    expect(await copySchemas(b.client, a.client, { settle: true })).toMatchObject({
      settled: [],
      conflicts: [],
      unchanged: 3,
    });
  });

  it("never copies a subject held while another registry settles", async () => {
    const a = redpandaLike();
    const b = redpandaLike();
    await a.client.register(settlingSubject("s-value"), { schema: "held" });
    await a.client.register("s-value", { schema: "x" });
    const r = await copySchemas(a.client, b.client, { settle: true });
    expect(r.copied.map((c) => c.subject)).toEqual(["s-value"]);
  });

  it("brings three regions to one history whichever order they copy in", async () => {
    const regions = [redpandaLike(), redpandaLike(), redpandaLike()];
    const s = "s-value";
    for (const r of regions) await r.client.importVersion(s, { schema: "v1", id: 1, version: 1 });
    await regions[0]!.client.importVersion(s, { schema: "a2", id: 2, version: 2 });
    await regions[1]!.client.importVersion(s, { schema: "b2", id: 1_000_001, version: 2 });
    await regions[2]!.client.importVersion(s, { schema: "c2", id: 2_000_001, version: 2 });
    await regions[2]!.client.importVersion(s, { schema: "c3", id: 2_000_002, version: 3 });
    // Each region copies from each other one, in an order of its own, twice over.
    for (const order of [
      [2, 0, 1],
      [1, 2, 0],
    ])
      for (const t of order)
        for (const src of [0, 1, 2].filter((x) => x !== t))
          await copySchemas(regions[src]!.client, regions[t]!.client, { settle: true });
    const want = [1, 2, 1_000_001, 2_000_001, 2_000_002].map((id, i) => [i + 1, id]);
    for (const r of regions) expect(r.history(s)).toEqual(want);
  });
});
