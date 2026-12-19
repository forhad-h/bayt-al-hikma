import { describe, expect, it, vi } from "vitest";

import { parseBBox, toOpenSkyBox } from "../geo/index.js";
import { STATES_T0 } from "./__fixtures__/states-nyc.js";
import {
  OPENSKY_API_URL,
  OpenSkyClient,
  OpenSkyError,
  OpenSkyRateLimitedError,
  type FetchFn,
} from "./client.js";

const API = "https://opensky.test/api";
const TOKEN_URL = "https://auth.opensky.test/token";
const NYC = toOpenSkyBox(parseBBox("40.4,-74.3,41.0,-73.6", { order: "latlon" }));
const creds = { clientId: "idrisi-client", clientSecret: "s3cret" };

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** A fetch stub that answers from a queue and records every call. */
function stubFetch(...responses: Array<Response | Error>) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    const next = responses.shift();
    if (next === undefined) throw new Error("unexpected fetch");
    if (next instanceof Error) throw next;
    return next;
  });
  return { fetch: fn as unknown as FetchFn, calls };
}

function client(fetch: FetchFn, withCreds = false, now = () => 0) {
  return new OpenSkyClient({
    apiUrl: API,
    tokenUrl: TOKEN_URL,
    timeoutMs: 5000,
    fetch,
    now,
    ...(withCreds ? { credentials: creds } : {}),
  });
}

describe("OpenSkyClient (anonymous)", () => {
  it("requests /states/all for the box without credentials", async () => {
    const stub = stubFetch(json(STATES_T0, 200, { "X-Rate-Limit-Remaining": "397" }));
    const c = client(stub.fetch);
    expect(c.auth).toBe("anonymous");

    const result = await c.fetchStates(NYC);

    expect(stub.calls).toHaveLength(1);
    const url = new URL(stub.calls[0]?.url ?? "");
    expect(`${url.origin}${url.pathname}`).toBe(`${API}/states/all`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      lamin: "40.4",
      lomin: "-74.3",
      lamax: "41",
      lomax: "-73.6",
    });
    const headers = stub.calls[0]?.init?.headers as Record<string, string>;
    expect(headers["authorization"]).toBeUndefined();
    expect(result).toEqual({
      kind: "ok",
      status: 200,
      response: STATES_T0,
      rateLimitRemaining: 397,
    });
  });

  it("reports a 429 with OpenSky's retry-after header", async () => {
    const stub = stubFetch(
      new Response("Too many requests", {
        status: 429,
        headers: { "X-Rate-Limit-Retry-After-Seconds": "1800", "X-Rate-Limit-Remaining": "0" },
      }),
    );
    await expect(client(stub.fetch).fetchStates(NYC)).resolves.toEqual({
      kind: "rate_limited",
      status: 429,
      retryAfterSeconds: 1800,
      rateLimitRemaining: 0,
    });
  });

  it("reports other HTTP errors with a body snippet", async () => {
    const stub = stubFetch(new Response("x".repeat(500), { status: 503 }));
    const result = await client(stub.fetch).fetchStates(NYC);
    expect(result.kind).toBe("http_error");
    expect(result.status).toBe(503);
    expect(result.kind === "http_error" && result.detail).toHaveLength(200);
  });

  it("throws OpenSkyError on network failure and on a bad body", async () => {
    await expect(
      client(stubFetch(new TypeError("fetch failed")).fetch).fetchStates(NYC),
    ).rejects.toThrow(OpenSkyError);
    await expect(
      client(stubFetch(new Response("<html>", { status: 200 })).fetch).fetchStates(NYC),
    ).rejects.toThrow(/not JSON/);
    await expect(client(stubFetch(json({ states: [] })).fetch).fetchStates(NYC)).rejects.toThrow(
      /numeric `time`/,
    );
  });
});

describe("OpenSkyClient (OAuth2 client credentials)", () => {
  it("gets a token, sends it as a bearer token and reuses it", async () => {
    const stub = stubFetch(
      json({ access_token: "tok-1", expires_in: 1800, token_type: "Bearer" }),
      json(STATES_T0),
      json(STATES_T0),
    );
    const c = client(stub.fetch, true);
    expect(c.auth).toBe("oauth2");

    await c.fetchStates(NYC);
    await c.fetchStates(NYC);

    expect(stub.calls.map((call) => call.url)).toEqual([
      TOKEN_URL,
      expect.stringContaining("/states/all"),
      expect.stringContaining("/states/all"),
    ]);
    const tokenCall = stub.calls[0]?.init;
    expect(tokenCall?.method).toBe("POST");
    expect(Object.fromEntries(new URLSearchParams(String(tokenCall?.body)))).toEqual({
      grant_type: "client_credentials",
      client_id: "idrisi-client",
      client_secret: "s3cret",
    });
    for (const call of stub.calls.slice(1)) {
      expect((call.init?.headers as Record<string, string>)["authorization"]).toBe("Bearer tok-1");
    }
  });

  it("refreshes the token shortly before it expires", async () => {
    let now = 0;
    const stub = stubFetch(
      json({ access_token: "tok-1", expires_in: 1800 }),
      json(STATES_T0),
      json({ access_token: "tok-2", expires_in: 1800 }),
      json(STATES_T0),
    );
    const c = client(stub.fetch, true, () => now);
    await c.fetchStates(NYC);
    now = 1800_000 - 30_000; // inside the 60 s safety margin
    await c.fetchStates(NYC);
    expect((stub.calls[3]?.init?.headers as Record<string, string>)["authorization"]).toBe(
      "Bearer tok-2",
    );
  });

  it("retries once with a new token after a 401", async () => {
    const stub = stubFetch(
      json({ access_token: "stale", expires_in: 1800 }),
      new Response("", { status: 401 }),
      json({ access_token: "fresh", expires_in: 1800 }),
      json(STATES_T0),
    );
    const result = await client(stub.fetch, true).fetchStates(NYC);
    expect(result.kind).toBe("ok");
    expect((stub.calls[3]?.init?.headers as Record<string, string>)["authorization"]).toBe(
      "Bearer fresh",
    );
  });

  it("fails loudly on rejected credentials", async () => {
    const stub = stubFetch(new Response('{"error":"invalid_client"}', { status: 401 }));
    await expect(client(stub.fetch, true).fetchStates(NYC)).rejects.toThrow(
      /token request answered 401/,
    );
  });
});

describe("OpenSkyClient (shared extras)", () => {
  it("defaults to the public API, asks for the world with no box, and sends extended and user-agent", async () => {
    const stub = stubFetch(json(STATES_T0));
    const c = new OpenSkyClient({ fetch: stub.fetch, extended: true, userAgent: "test/1.0" });
    await c.fetchStates(null);
    expect(stub.calls[0]?.url).toBe(`${OPENSKY_API_URL}/states/all?extended=1`);
    expect((stub.calls[0]?.init?.headers as Record<string, string>)["user-agent"]).toBe("test/1.0");
  });

  it("treats empty credentials as anonymous", () => {
    const c = new OpenSkyClient({ credentials: { clientId: "", clientSecret: "" } });
    expect(c.auth).toBe("anonymous");
  });

  it("remembers the remaining credits", async () => {
    const stub = stubFetch(json(STATES_T0, 200, { "X-Rate-Limit-Remaining": "12" }));
    const c = client(stub.fetch);
    expect(c.remainingCredits).toBeNull();
    await c.fetchStates(NYC);
    expect(c.remainingCredits).toBe(12);
  });

  it("aborts with the caller's signal", async () => {
    const fetch: FetchFn = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const controller = new AbortController();
    const pending = client(fetch).fetchStates(NYC, { signal: controller.signal });
    controller.abort(new Error("stopped"));
    await expect(pending).rejects.toBeInstanceOf(OpenSkyError);
  });

  it("fetchStatesOrThrow returns the response or throws typed errors", async () => {
    const ok = await client(stubFetch(json(STATES_T0)).fetch).fetchStatesOrThrow(NYC);
    expect(ok.time).toBe(STATES_T0.time);

    const limited = client(
      stubFetch(
        new Response("", { status: 429, headers: { "X-Rate-Limit-Retry-After-Seconds": "90" } }),
      ).fetch,
    ).fetchStatesOrThrow(NYC);
    await expect(limited).rejects.toMatchObject({
      name: "OpenSkyRateLimitedError",
      retryAfterSeconds: 90,
      status: 429,
    });
    await expect(limited).rejects.toBeInstanceOf(OpenSkyRateLimitedError);

    const failed = client(
      stubFetch(new Response("down", { status: 503 })).fetch,
    ).fetchStatesOrThrow(NYC);
    await expect(failed).rejects.toMatchObject({ name: "OpenSkyError", status: 503 });
  });
});
