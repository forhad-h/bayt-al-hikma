import { describe, expect, it } from "vitest";

import { SchemaRegistryClient } from "./client.js";
import { copySchemas } from "./copy.js";
import { idBlock, registerInBlock } from "./blocks.js";

interface Version {
  id: number;
  version: number;
  schema: string;
  schemaType: string;
}

/** An in-memory registry that, like Redpanda, gives a plain register the highest id it holds plus one. */
function registry(opts: { incompatible?: boolean } = {}) {
  const subjects = new Map<string, Version[]>();
  const byId = new Map<number, string>();
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const impl = (async (url: string, init: RequestInit) => {
    const path = decodeURIComponent(new URL(url).pathname);
    const method = init.method ?? "GET";
    const body = init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
    let m: RegExpMatchArray | null;
    if (path === "/subjects") return json(200, [...subjects.keys()]);
    if ((m = path.match(/^\/compatibility\/subjects\/([^/]+)\/versions\/latest$/)))
      return subjects.has(m[1]!)
        ? json(200, {
            is_compatible: !opts.incompatible,
            messages: opts.incompatible ? ["field 1 changed type"] : [],
          })
        : json(404, { error_code: 40401 });
    if ((m = path.match(/^\/subjects\/([^/]+)$/)) && method === "POST") {
      const v = (subjects.get(m[1]!) ?? []).find((x) => x.schema === body.schema);
      return v ? json(200, { subject: m[1], ...v }) : json(404, { error_code: 40403 });
    }
    if ((m = path.match(/^\/subjects\/([^/]+)\/versions$/))) {
      const vs = subjects.get(m[1]!) ?? [];
      if (method === "GET")
        return vs.length
          ? json(
              200,
              vs.map((v) => v.version),
            )
          : json(404, { error_code: 40401 });
      // Like Redpanda: one id per schema, which a plain register reuses; an
      // explicit other id for a schema it already holds is refused.
      const heldAs = [...byId].find(([, schema]) => schema === body.schema)?.[0];
      if (body.id !== undefined && heldAs !== undefined && heldAs !== body.id)
        return json(409, {
          error_code: 42207,
          message: `Schema already registered with id ${heldAs} instead of input id ${body.id}`,
        });
      // An explicit id it already uses is refused, even for the same schema.
      if (body.id !== undefined && byId.has(body.id as number))
        return json(409, {
          error_code: 42207,
          message: `Overwrite new schema with id ${body.id as number} is not permitted.`,
        });
      const id = (body.id as number | undefined) ?? heldAs ?? Math.max(0, ...byId.keys()) + 1;
      byId.set(id, body.schema as string);
      vs.push({
        id,
        version: (body.version as number | undefined) ?? vs.length + 1,
        schema: body.schema as string,
        schemaType: (body.schemaType as string) ?? "AVRO",
      });
      subjects.set(m[1]!, vs);
      return json(200, { id });
    }
    if ((m = path.match(/^\/subjects\/([^/]+)\/versions\/(\d+|latest)$/))) {
      const vs = subjects.get(m[1]!) ?? [];
      const v = m[2] === "latest" ? vs.at(-1) : vs.find((x) => x.version === Number(m![2]));
      return v ? json(200, { subject: m[1], ...v }) : json(404, { error_code: 40402 });
    }
    if (path.startsWith("/config/")) return json(404, { error_code: 40408 });
    return json(404, { message: `no route ${method} ${path}` });
  }) as unknown as typeof fetch;
  return { client: new SchemaRegistryClient({ url: "http://sr", fetch: impl }), subjects, byId };
}

describe("id blocks", () => {
  it("gives each region its own range", () => {
    expect(idBlock(0)).toEqual({ first: 1, last: 1_000_000 });
    expect(idBlock(2, 100)).toEqual({ first: 201, last: 300 });
    expect(() => idBlock(-1)).toThrow();
  });

  it("registers in its own block, after ids copied in from another, and finds a schema it already holds", async () => {
    const a = registry();
    const b = registry();
    expect(await registerInBlock(a.client, "t-value", { schema: "v1" }, idBlock(0))).toBe(1);
    await copySchemas(a.client, b.client);
    // Region a is gone; b takes over with its own block.
    expect(await registerInBlock(b.client, "t-value", { schema: "v2" }, idBlock(1))).toBe(
      1_000_001,
    );
    expect(await registerInBlock(b.client, "other-value", { schema: "o" }, idBlock(1))).toBe(
      1_000_002,
    );
    expect(await registerInBlock(b.client, "t-value", { schema: "v2" }, idBlock(1))).toBe(
      1_000_001,
    );
    expect(b.subjects.get("t-value")!.map((v) => [v.version, v.id])).toEqual([
      [1, 1],
      [2, 1_000_001],
    ]);
    // a comes back, copies b's, and its next id stays in its own block.
    expect((await copySchemas(b.client, a.client)).conflicts).toEqual([]);
    expect(await registerInBlock(a.client, "t-value", { schema: "v3" }, idBlock(0))).toBe(2);
    expect(a.subjects.get("t-value")!.map((v) => v.id)).toEqual([1, 1_000_001, 2]);
  });

  it("gives a schema already held under another subject the id it has there", async () => {
    const a = registry();
    const b = registry();
    expect(await registerInBlock(a.client, "alerts-value", { schema: "shared" }, idBlock(0))).toBe(
      1,
    );
    await copySchemas(a.client, b.client);
    // The same schema under a new subject, in another region's block: still id 1,
    // as the registry keeps one id per schema (it refuses another explicit id).
    expect(await registerInBlock(b.client, "dlq-value", { schema: "shared" }, idBlock(1))).toBe(1);
    expect(b.subjects.get("dlq-value")!.map((v) => [v.version, v.id])).toEqual([[1, 1]]);
    // And in its own region too, with nothing else registered since.
    expect(await registerInBlock(a.client, "dlq-value", { schema: "shared" }, idBlock(0))).toBe(1);
    // A new schema still takes the next id in the block.
    expect(await registerInBlock(b.client, "dlq-value", { schema: "new" }, idBlock(1))).toBe(
      1_000_001,
    );
  });

  it("refuses a schema the subject's compatibility level rejects", async () => {
    const r = registry({ incompatible: true });
    r.subjects.set("t-value", [{ id: 1, version: 1, schema: "v1", schemaType: "AVRO" }]);
    await expect(
      registerInBlock(r.client, "t-value", { schema: "v2" }, idBlock(0)),
    ).rejects.toThrow(/not compatible/);
  });
});
