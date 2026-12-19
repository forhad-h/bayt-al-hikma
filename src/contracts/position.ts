/**
 * Position event v1: one position fix for one tracked asset, as it travels
 * between platforms (Kafka/Redpanda, Redis Streams, NATS, HTTP).
 *
 * This is Ibn Majid's telemetry event v1 (`telemetry.raw`), adopted as the
 * shared wire format so al-Idrisi, Ibn Majid and Nizam al-Mulk can exchange
 * tracks without adapters. The language-neutral definition is
 * `spec/position-event.v1.schema.json`; Go and Python services validate
 * against that file. This module is the TypeScript side, with no runtime
 * dependency (no zod), and a test keeps the two in step.
 */

export const POSITION_EVENT_SCHEMA_VERSION = 1 as const;

export const ASSET_TYPES = ["vehicle", "aircraft", "vessel", "person", "other"] as const;
export type AssetType = (typeof ASSET_TYPES)[number];

export interface PositionEvent {
  readonly schema_version: typeof POSITION_EVENT_SCHEMA_VERSION;
  /** Unique per fix; used for tracing and de-duplication. */
  readonly event_id: string;
  /** Ingestion channel, a lowercase slug: `opensky`, `aisstream`, `fleet-mqtt`, `sim`. */
  readonly source: string;
  /** The source's own id: ICAO24, MMSI, IMEI, plate. Lowercase for ICAO24. */
  readonly external_id: string;
  readonly asset_type: AssetType;
  readonly callsign?: string | null;
  /** Time of the fix (not of ingestion), ISO-8601 with offset. */
  readonly ts: string;
  readonly lat: number;
  readonly lon: number;
  readonly speed_mps?: number | null;
  /** Degrees clockwise from true north, 0..360. */
  readonly heading_deg?: number | null;
  /** Metres above mean sea level when known. */
  readonly altitude_m?: number | null;
  readonly accuracy_m?: number | null;
  readonly battery_pct?: number | null;
  /** Signature from the edge device (Ibn Majid plan 11). */
  readonly signature?: string | null;
  /** Slow-changing asset attributes (origin country, vessel name, ...). */
  readonly asset_metadata?: Readonly<Record<string, unknown>>;
}

export type PositionEventResult =
  | { readonly ok: true; readonly event: PositionEvent }
  | { readonly ok: false; readonly error: string };

const SOURCE_SLUG = /^[a-z0-9][a-z0-9._-]*$/;
/** RFC 3339 date-time with a required offset (`Z` or `±hh:mm`). */
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

const KEYS = new Set([
  "schema_version",
  "event_id",
  "source",
  "external_id",
  "asset_type",
  "callsign",
  "ts",
  "lat",
  "lon",
  "speed_mps",
  "heading_deg",
  "altitude_m",
  "accuracy_m",
  "battery_pct",
  "signature",
  "asset_metadata",
]);

const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Validates an unknown value (a decoded message) as a position event.
 * Reports every problem at once, as `field: reason; field: reason`.
 */
export function parsePositionEvent(value: unknown): PositionEventResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: "(root): must be an object" };
  }
  const v = value as Record<string, unknown>;
  const problems: string[] = [];
  const problem = (field: string, reason: string) => problems.push(`${field}: ${reason}`);

  for (const key of Object.keys(v)) if (!KEYS.has(key)) problem(key, "unknown field");

  if (v.schema_version !== POSITION_EVENT_SCHEMA_VERSION) {
    problem("schema_version", `must be ${POSITION_EVENT_SCHEMA_VERSION}`);
  }
  const string = (field: string, max: number, required: boolean, pattern?: RegExp): void => {
    const s = v[field];
    if (s === undefined || (!required && s === null)) {
      if (required) problem(field, "is required");
      return;
    }
    if (typeof s !== "string") problem(field, "must be a string");
    else if (required && s.length === 0) problem(field, "must not be empty");
    else if (s.length > max) problem(field, `must be at most ${max} characters`);
    else if (pattern && !pattern.test(s)) problem(field, "has the wrong format");
  };
  string("event_id", 200, true);
  string("source", 64, true, SOURCE_SLUG);
  string("external_id", 128, true);
  string("callsign", 64, false);
  string("signature", 1024, false);
  if (!(ASSET_TYPES as readonly unknown[]).includes(v.asset_type)) {
    problem("asset_type", `must be one of ${ASSET_TYPES.join(", ")}`);
  }
  if (typeof v.ts !== "string" || !ISO_WITH_OFFSET.test(v.ts) || Number.isNaN(Date.parse(v.ts))) {
    problem("ts", "must be an ISO-8601 date-time with an offset");
  }

  const number = (field: string, required: boolean, min?: number, max?: number): void => {
    const n = v[field];
    if (n === undefined || (!required && n === null)) {
      if (required) problem(field, "is required");
      return;
    }
    if (!isFiniteNumber(n)) problem(field, "must be a finite number");
    else if (min !== undefined && n < min) problem(field, `must be at least ${min}`);
    else if (max !== undefined && n > max) problem(field, `must be at most ${max}`);
  };
  number("lat", true, -90, 90);
  number("lon", true, -180, 180);
  number("speed_mps", false, 0);
  number("heading_deg", false, 0, 360);
  number("altitude_m", false);
  number("accuracy_m", false, 0);
  number("battery_pct", false, 0, 100);

  const meta = v.asset_metadata;
  if (meta !== undefined && (typeof meta !== "object" || meta === null || Array.isArray(meta))) {
    problem("asset_metadata", "must be an object");
  }

  if (problems.length > 0) return { ok: false, error: problems.join("; ") };
  return { ok: true, event: v as unknown as PositionEvent };
}

/** Message key that keeps every fix of one asset on one partition, in order. */
export function assetKey(event: Pick<PositionEvent, "source" | "external_id">): string {
  return `${event.source}:${event.external_id}`;
}

/** UTF-8 JSON, the v1 encoding. */
export function encodePositionEvent(event: PositionEvent): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(event));
}

/** Decodes a UTF-8 JSON message (Buffer or Uint8Array) and validates it. */
export function decodePositionEvent(bytes: Uint8Array | null | undefined): PositionEventResult {
  if (!bytes || bytes.length === 0) return { ok: false, error: "(root): empty message" };
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    return { ok: false, error: `(root): invalid JSON: ${(error as Error).message}` };
  }
  return parsePositionEvent(json);
}
