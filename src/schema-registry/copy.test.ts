import { describe, expect, it } from "vitest";

import { SchemaRegistryClient } from "./client.js";
import { copySchemas } from "./copy.js";

interface Version {
  id: number;
  version: number;
  schema: string;
  schemaType: string;
}

/** A small in-memory registry behind `fetch`: enough of the REST API for copying. */
function registry(opts: { explicitIds?: "always" | "import" } = {}) {
  const subjects = new Map<string, Version[]>();
  const config = new Map<string, string>();
  const modes = new Map<string, string>();
  let nextId = 1;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const impl = (async (url: string, init: RequestInit) => {
    const path = decodeURIComponent(new URL(url).pathname);
    const method = init.method ?? "GET";
    const body = init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
    let m: RegExpMatchArray | null;
    if (path === "/subjects") return json(200, [...subjects.keys()]);
    if ((m = path.match(/^\/subjects\/([^/]+)\/versions$/))) {
      const vs = subjects.get(m[1]!) ?? [];
      if (method === "GET")
        return vs.length
          ? json(
              200,
              vs.map((v) => v.version),
            )
          : json(404, { error_code: 40401 });
      if (body.id !== undefined && opts.explicitIds === "import" && modes.get(m[1]!) !== "IMPORT")
        return json(422, { error_code: 42205, message: "Subject is not in import mode" });
      // Like Redpanda: an id it already uses isn't taken again, even for the same
      // schema, and the same schema without an id gets the id it has.
      const all = [...subjects.values()].flat();
      if (
        body.id !== undefined &&
        opts.explicitIds !== "import" &&
        all.some((v) => v.id === body.id)
      )
        return json(422, {
          error_code: 42207,
          message: `Overwrite new schema with id ${body.id as number} is not permitted.`,
        });
      const same =
        body.id === undefined ? all.find((v) => v.schema === body.schema)?.id : undefined;
      const id = (body.id as number | undefined) ?? same ?? nextId++;
      nextId = Math.max(nextId, id + 1);
      const version = (body.version as number | undefined) ?? vs.length + 1;
      vs.push({
        id,
        version,
        schema: body.schema as string,
        schemaType: (body.schemaType as string) ?? "AVRO",
      });
      subjects.set(m[1]!, vs);
      return json(200, { id });
    }
    if ((m = path.match(/^\/schemas\/ids\/(\d+)$/))) {
      const v = [...subjects.values()].flat().find((x) => x.id === Number(m![1]));
      return v
        ? json(200, { schema: v.schema, schemaType: v.schemaType })
        : json(404, { error_code: 40403 });
    }
    if ((m = path.match(/^\/subjects\/([^/]+)\/versions\/(\d+|latest)$/))) {
      const vs = subjects.get(m[1]!) ?? [];
      const v = m[2] === "latest" ? vs.at(-1) : vs.find((x) => x.version === Number(m![2]));
      return v ? json(200, { subject: m[1], ...v }) : json(404, { error_code: 40402 });
    }
    if ((m = path.match(/^\/config\/([^/]+)$/))) {
      if (method === "PUT") {
        config.set(m[1]!, body.compatibility as string);
        return json(200, body);
      }
      const level = config.get(m[1]!);
      return level ? json(200, { compatibilityLevel: level }) : json(404, { error_code: 40408 });
    }
    if ((m = path.match(/^\/mode\/([^/]+)$/))) {
      modes.set(m[1]!, body.mode as string);
      return json(200, body);
    }
    return json(404, { message: `no route ${method} ${path}` });
  }) as unknown as typeof fetch;
  return {
    client: new SchemaRegistryClient({ url: "http://sr", fetch: impl }),
    subjects,
    config,
    modes,
  };
}

describe("copySchemas", () => {
  it("copies a schema two subjects share, keeping its one id in both", async () => {
    const leader = registry();
    const copy = registry();
    const id = await leader.client.register("alerts-value", { schema: "shared" });
    expect(await leader.client.register("dlq-value", { schema: "shared" })).toBe(id);
    const result = await copySchemas(leader.client, copy.client);
    expect(result.conflicts).toEqual([]);
    expect(copy.subjects.get("alerts-value")!.map((v) => v.id)).toEqual([id]);
    expect(copy.subjects.get("dlq-value")!.map((v) => v.id)).toEqual([id]);
  });

  it("copies every version with its id and the subject's compatibility, then finds nothing to do", async () => {
    const leader = registry();
    const copy = registry();
    await leader.client.register("other-value", { schema: "a" });
    await leader.client.register("telemetry.raw-value", { schema: "v1", schemaType: "PROTOBUF" });
    await leader.client.register("telemetry.raw-value", { schema: "v2", schemaType: "PROTOBUF" });
    await leader.client.setCompatibility("telemetry.raw-value", "BACKWARD");

    const first = await copySchemas(leader.client, copy.client);
    expect(first.copied).toEqual([
      { subject: "other-value", version: 1, id: 1 },
      { subject: "telemetry.raw-value", version: 1, id: 2 },
      { subject: "telemetry.raw-value", version: 2, id: 3 },
    ]);
    expect(first.compatibility).toEqual(["telemetry.raw-value"]);
    expect(first.conflicts).toEqual([]);
    expect(copy.subjects.get("telemetry.raw-value")).toEqual(
      leader.subjects.get("telemetry.raw-value"),
    );
    expect(copy.config.get("telemetry.raw-value")).toBe("BACKWARD");

    const again = await copySchemas(leader.client, copy.client);
    expect(again).toEqual({ copied: [], unchanged: 3, compatibility: [], conflicts: [] });
  });

  it("copies only the subjects asked for", async () => {
    const leader = registry();
    const copy = registry();
    await leader.client.register("a-value", { schema: "a" });
    await leader.client.register("b-value", { schema: "b" });
    const result = await copySchemas(leader.client, copy.client, {
      subjects: ["b-value", "missing-value"],
    });
    expect(result.copied).toEqual([{ subject: "b-value", version: 1, id: 2 }]);
    expect([...copy.subjects.keys()]).toEqual(["b-value"]);
  });

  it("leaves a version registered on the target first alone and reports it", async () => {
    const leader = registry();
    const copy = registry();
    await copy.client.register("unrelated-value", { schema: "u" }); // takes id 1 on the target
    await copy.client.register("s-value", { schema: "local" }); // version 1, id 2
    await leader.client.register("s-value", { schema: "leader" }); // version 1, id 1
    const result = await copySchemas(leader.client, copy.client);
    expect(result.copied).toEqual([]);
    expect(result.conflicts).toEqual([
      { subject: "s-value", version: 1, id: 1, reason: "the target holds id 2 as version 1" },
    ]);
    expect(copy.subjects.get("s-value")!.map((v) => v.schema)).toEqual(["local"]);
  });

  it("puts each subject in IMPORT mode while copying when the target needs it", async () => {
    const leader = registry();
    const copy = registry({ explicitIds: "import" });
    await leader.client.register("s-value", { schema: "x" });
    const refused = await copySchemas(leader.client, copy.client);
    expect(refused.copied).toEqual([]);
    expect(refused.conflicts[0]!.reason).toContain("not in import mode");

    const result = await copySchemas(leader.client, copy.client, { importMode: true });
    expect(result.copied).toEqual([{ subject: "s-value", version: 1, id: 1 }]);
    expect(copy.modes.get("s-value")).toBe("READWRITE");
  });
});

describe("SchemaRegistryClient lookup", () => {
  it("finds a registered schema without registering it, and returns undefined otherwise", async () => {
    const calls: string[] = [];
    const responses: Array<[number, unknown]> = [
      [200, { subject: "s", id: 7, version: 2, schema: "x" }],
      [404, { error_code: 40403, message: "Schema not found" }],
    ];
    const impl = (async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${url}`);
      const [status, body] = responses.shift()!;
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
    const client = new SchemaRegistryClient({ url: "http://sr", fetch: impl });
    expect(await client.lookup("s", { schema: "x", schemaType: "PROTOBUF" })).toEqual({
      id: 7,
      version: 2,
    });
    expect(await client.lookup("s", { schema: "y", schemaType: "PROTOBUF" })).toBeUndefined();
    expect(calls).toEqual(["POST http://sr/subjects/s", "POST http://sr/subjects/s"]);
  });
});
