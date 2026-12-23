/**
 * USGS earthquake feeds (GeoJSON summary feeds,
 * https://earthquake.usgs.gov/earthquakes/feed/v1.0/geojson.php): a strict
 * parser, a small conditional-GET client and the mapping to position events.
 *
 * Built with al-Idrisi Plan 10; Nizam al-Mulk Plan 06 needs the same feed.
 * The parser never throws on a bad feature: it skips it and counts why, so
 * one malformed event never hides the rest.
 */
import { POSITION_EVENT_SCHEMA_VERSION, type PositionEvent } from "../contracts/position.js";

/** Summary feeds by magnitude and period; any feed URL of the same shape works. */
export const USGS_FEEDS = {
  significantMonth:
    "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/significant_month.geojson",
  m45Week: "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_week.geojson",
  m25Week: "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_week.geojson",
  m25Day: "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson",
  allHour: "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_hour.geojson",
} as const;

/** One earthquake from a feed, with names in this package's style. */
export interface Earthquake {
  /** USGS event id, e.g. `us7000abcd`: stable across revisions. */
  readonly id: string;
  /** Origin time, epoch ms. */
  readonly time: number;
  /** Last revision, epoch ms. */
  readonly updated: number;
  readonly lat: number;
  readonly lon: number;
  /** Depth below sea level, km (negative for events above it). */
  readonly depthKm: number | null;
  readonly magnitude: number | null;
  readonly magType: string | null;
  readonly place: string | null;
  readonly title: string | null;
  /** The event page on usgs.gov. */
  readonly url: string | null;
  /** `automatic` or `reviewed`. */
  readonly status: string | null;
  /** PAGER alert level: green, yellow, orange, red, or null. */
  readonly alert: string | null;
  readonly tsunami: boolean;
  /** USGS significance, 0 to about 1000. */
  readonly significance: number | null;
}

export type UsgsSkipReason = "malformed" | "no_position";

export interface UsgsFeed {
  /** When USGS generated the feed, epoch ms (null if absent). */
  readonly generated: number | null;
  readonly title: string | null;
  readonly earthquakes: readonly Earthquake[];
  readonly skipped: Record<UsgsSkipReason, number>;
}

export class UsgsFeedError extends Error {
  override readonly name = "UsgsFeedError";
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : null;

/**
 * Parses a GeoJSON summary feed. Throws {@link UsgsFeedError} only when the
 * body is not a FeatureCollection at all; bad features are skipped and
 * counted. Duplicate ids keep the latest revision.
 */
export function parseUsgsFeed(body: unknown): UsgsFeed {
  if (!isObject(body) || body["type"] !== "FeatureCollection" || !Array.isArray(body["features"])) {
    throw new UsgsFeedError("not a GeoJSON FeatureCollection");
  }
  const meta = isObject(body["metadata"]) ? body["metadata"] : {};
  const skipped: Record<UsgsSkipReason, number> = { malformed: 0, no_position: 0 };
  const byId = new Map<string, Earthquake>();

  for (const feature of body["features"] as unknown[]) {
    if (!isObject(feature) || !isObject(feature["properties"])) {
      skipped.malformed += 1;
      continue;
    }
    const p = feature["properties"];
    const id =
      str(feature["id"]) ??
      str(p["code"] !== undefined ? `${String(p["net"] ?? "")}${String(p["code"])}` : undefined);
    const time = num(p["time"]);
    if (id === null || time === null) {
      skipped.malformed += 1;
      continue;
    }
    const geometry = feature["geometry"];
    const coords =
      isObject(geometry) && Array.isArray(geometry["coordinates"]) ? geometry["coordinates"] : null;
    const lon = num(coords?.[0]);
    const lat = num(coords?.[1]);
    if (lon === null || lat === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      skipped.no_position += 1;
      continue;
    }
    const quake: Earthquake = {
      id,
      time,
      updated: num(p["updated"]) ?? time,
      lat,
      lon,
      depthKm: num(coords?.[2]),
      magnitude: num(p["mag"]),
      magType: str(p["magType"]),
      place: str(p["place"]),
      title: str(p["title"]),
      url: str(p["url"]),
      status: str(p["status"]),
      alert: str(p["alert"]),
      tsunami: p["tsunami"] === 1 || p["tsunami"] === true,
      significance: num(p["sig"]),
    };
    const prev = byId.get(id);
    if (!prev || prev.updated <= quake.updated) byId.set(id, quake);
  }

  return {
    generated: num(meta["generated"]),
    title: str(meta["title"]),
    earthquakes: [...byId.values()],
    skipped,
  };
}

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export type FetchUsgsResult =
  | {
      readonly kind: "ok";
      readonly status: number;
      readonly feed: UsgsFeed;
      readonly etag: string | null;
    }
  | { readonly kind: "not_modified"; readonly status: 304 }
  | { readonly kind: "http_error"; readonly status: number; readonly detail: string };

export interface FetchUsgsOptions {
  /** The ETag of the last answer: an unchanged feed then costs a 304. */
  readonly etag?: string | null;
  /** @default 15000 */
  readonly timeoutMs?: number;
  readonly fetch?: FetchFn;
  readonly userAgent?: string;
}

/**
 * Fetches and parses a feed. Network failures, timeouts and unreadable
 * bodies throw {@link UsgsFeedError}; HTTP errors come back as `http_error`.
 */
export async function fetchUsgsFeed(
  url: string,
  options: FetchUsgsOptions = {},
): Promise<FetchUsgsResult> {
  const headers: Record<string, string> = {
    accept: "application/geo+json, application/json",
    "user-agent": options.userAgent ?? "bayt-al-hikma",
  };
  if (options.etag) headers["if-none-match"] = options.etag;
  let res: Response;
  try {
    res = await (options.fetch ?? fetch)(url, {
      headers,
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    });
  } catch (error) {
    throw new UsgsFeedError(`USGS feed request failed: ${(error as Error).message}`, {
      cause: error,
    });
  }
  if (res.status === 304) return { kind: "not_modified", status: 304 };
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    return { kind: "http_error", status: res.status, detail };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch (error) {
    throw new UsgsFeedError("USGS feed body is not JSON", { cause: error });
  }
  return {
    kind: "ok",
    status: res.status,
    feed: parseUsgsFeed(body),
    etag: res.headers.get("etag"),
  };
}

/** An earthquake as a position event (`asset_type` other, source `usgs`). */
export function earthquakeToPositionEvent(quake: Earthquake, eventId: string): PositionEvent {
  return {
    schema_version: POSITION_EVENT_SCHEMA_VERSION,
    event_id: eventId,
    source: "usgs",
    external_id: quake.id,
    asset_type: "other",
    callsign: null,
    ts: new Date(quake.time).toISOString(),
    lat: quake.lat,
    lon: quake.lon,
    altitude_m: quake.depthKm === null ? null : -quake.depthKm * 1000,
    asset_metadata: {
      kind: "earthquake",
      magnitude: quake.magnitude,
      mag_type: quake.magType,
      depth_km: quake.depthKm,
      place: quake.place,
      url: quake.url,
      tsunami: quake.tsunami,
      alert: quake.alert,
    },
  };
}
