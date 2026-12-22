import { describe, expect, it } from "vitest";

import { SchemaRegistryClient, SchemaRegistryError, valueSubject } from "./client.js";

interface Call {
  method: string;
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

function mock(responses: Array<[number, unknown]>) {
  const calls: Call[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({
      method: init.method ?? "GET",
      url,
      body: init.body ? JSON.parse(init.body as string) : undefined,
      headers: init.headers as Record<string, string>,
    });
    const [status, body] = responses.shift() ?? [500, { message: "no response queued" }];
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { calls, impl };
}

describe("SchemaRegistryClient", () => {
  it("registers a Protobuf schema under the topic's value subject", async () => {
    const { calls, impl } = mock([[200, { id: 3 }]]);
    const client = new SchemaRegistryClient({
      url: "http://sr:8081/",
      fetch: impl,
      username: "u",
      password: "p",
    });
    expect(
      await client.register(valueSubject("telemetry.raw"), {
        schema: "syntax",
        schemaType: "PROTOBUF",
      }),
    ).toBe(3);
    expect(calls[0]).toMatchObject({
      method: "POST",
      url: "http://sr:8081/subjects/telemetry.raw-value/versions",
      body: { schema: "syntax", schemaType: "PROTOBUF" },
    });
    expect(calls[0]!.headers.Authorization).toBe(`Basic ${btoa("u:p")}`);
  });

  it("reports compatibility, and treats a new subject as compatible", async () => {
    const { calls, impl } = mock([
      [200, { is_compatible: false, messages: ["field 7 changed type"] }],
      [404, { error_code: 40401, message: "Subject not found" }],
    ]);
    const client = new SchemaRegistryClient({ url: "http://sr", fetch: impl });
    expect(await client.checkCompatibility("s", { schema: "x", schemaType: "PROTOBUF" })).toEqual({
      compatible: false,
      messages: ["field 7 changed type"],
    });
    expect(calls[0]!.url).toBe("http://sr/compatibility/subjects/s/versions/latest?verbose=true");
    expect(await client.checkCompatibility("new", { schema: "x" })).toEqual({
      compatible: true,
      messages: [],
    });
    // AVRO is the registry's default, so it is left out of the body.
    expect(calls[1]!.body).toEqual({ schema: "x" });
  });

  it("raises the registry's error code when a breaking change is registered", async () => {
    const { impl } = mock([
      [409, { error_code: 409, message: "Schema being registered is incompatible" }],
    ]);
    const client = new SchemaRegistryClient({ url: "http://sr", fetch: impl });
    const error = await client
      .register("s", { schema: "x", schemaType: "PROTOBUF" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SchemaRegistryError);
    expect(error).toMatchObject({ status: 409, errorCode: 409 });
  });

  it("sets and reads compatibility, falling back to the global level", async () => {
    const { calls, impl } = mock([
      [200, { compatibility: "BACKWARD" }],
      [404, { error_code: 40408, message: "not found" }],
      [200, { compatibilityLevel: "FULL" }],
      [404, { error_code: 40401 }],
    ]);
    const client = new SchemaRegistryClient({ url: "http://sr", fetch: impl });
    await client.setCompatibility("s", "BACKWARD");
    expect(calls[0]).toMatchObject({
      method: "PUT",
      url: "http://sr/config/s",
      body: { compatibility: "BACKWARD" },
    });
    expect(await client.getCompatibility("s")).toBe("FULL");
    expect(await client.listVersions("missing")).toEqual([]);
  });
});
