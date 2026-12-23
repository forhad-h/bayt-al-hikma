import { describe, expect, it, vi } from "vitest";

import { parsePositionEvent } from "../contracts/position.js";
import { FEED, T0 } from "./__fixtures__/feed.js";
import { earthquakeToPositionEvent, fetchUsgsFeed, parseUsgsFeed, UsgsFeedError } from "./index.js";

describe("parseUsgsFeed", () => {
  const feed = parseUsgsFeed(FEED);

  it("maps features, keeping the latest revision of each event", () => {
    expect(feed.earthquakes.map((q) => q.id)).toEqual(["ak0001", "us7000b"]);
    expect(feed.earthquakes[0]).toEqual({
      id: "ak0001",
      time: T0,
      updated: T0 + 120_000,
      lat: 61.2,
      lon: -150.1,
      depthKm: 35.4,
      magnitude: 4.6,
      magType: "ml",
      place: "12 km SSW of Somewhere, Alaska",
      title: "M 4.6 - 12 km SSW of Somewhere, Alaska",
      url: "https://earthquake.usgs.gov/earthquakes/eventpage/ak0001",
      status: "reviewed",
      alert: null,
      tsunami: false,
      significance: 326,
    });
    expect(feed.earthquakes[1]).toMatchObject({ tsunami: true, alert: "yellow", url: null });
    expect(feed.generated).toBe(T0 + 600_000);
  });

  it("skips and counts features it can't use", () => {
    expect(feed.skipped).toEqual({ malformed: 1, no_position: 1 });
  });

  it("refuses something that is not a feature collection", () => {
    expect(() => parseUsgsFeed({ type: "Feature" })).toThrow(UsgsFeedError);
    expect(() => parseUsgsFeed(null)).toThrow(UsgsFeedError);
  });
});

describe("earthquakeToPositionEvent", () => {
  it("is a valid position event v1, depth as negative altitude", () => {
    const quake = parseUsgsFeed(FEED).earthquakes[0];
    if (!quake) throw new Error("fixture");
    const event = earthquakeToPositionEvent(quake, "e1");
    expect(parsePositionEvent(JSON.parse(JSON.stringify(event))).ok).toBe(true);
    expect(event).toMatchObject({
      source: "usgs",
      external_id: "ak0001",
      asset_type: "other",
      altitude_m: -35400,
      asset_metadata: { kind: "earthquake", magnitude: 4.6 },
    });
  });
});

describe("fetchUsgsFeed", () => {
  it("parses a 200 and returns its ETag", async () => {
    const fetch = vi.fn(async () => Response.json(FEED, { headers: { etag: '"abc"' } }));
    const result = await fetchUsgsFeed("https://x.test/feed", { fetch });
    expect(result).toMatchObject({ kind: "ok", status: 200, etag: '"abc"' });
    if (result.kind === "ok") expect(result.feed.earthquakes).toHaveLength(2);
  });

  it("sends the last ETag and reports not modified", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 304 }));
    expect(await fetchUsgsFeed("https://x.test/feed", { fetch, etag: '"abc"' })).toEqual({
      kind: "not_modified",
      status: 304,
    });
    const init = (fetch.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>)["if-none-match"]).toBe('"abc"');
  });

  it("returns HTTP errors and throws on network failures", async () => {
    const err = await fetchUsgsFeed("https://x.test/feed", {
      fetch: async () => new Response("down", { status: 503 }),
    });
    expect(err).toEqual({ kind: "http_error", status: 503, detail: "down" });
    await expect(
      fetchUsgsFeed("https://x.test/feed", {
        fetch: async () => {
          throw new Error("ECONNRESET");
        },
      }),
    ).rejects.toThrow(UsgsFeedError);
  });
});
