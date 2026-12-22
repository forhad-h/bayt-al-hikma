/**
 * Position event v2: the Protobuf encoding of position event v1. The schema is
 * `spec/position-event.v2.proto` (a test keeps the copy below identical). Encode
 * and decode work on the v1 `PositionEvent` type, so services keep one in-memory
 * shape whichever encoding a message used; decoding validates with
 * `parsePositionEvent`.
 *
 * Differences from v1 JSON on a round trip: `ts` comes back as UTC with
 * milliseconds (`2026-12-18T16:00:00.000Z`), absent optional fields come back
 * absent (never `null`), and `asset_metadata` travels as JSON text.
 */
import protobuf from "protobufjs";
import {
  ASSET_TYPES,
  parsePositionEvent,
  type AssetType,
  type PositionEvent,
  type PositionEventResult,
} from "./position.js";

/** Fully qualified name of the message, as registries and message indexes refer to it. */
export const POSITION_EVENT_V2_MESSAGE = "bayt.position.v2.PositionEvent";

/** The text of `spec/position-event.v2.proto`, for registering with a schema registry. */
export const POSITION_EVENT_V2_PROTO =
  "// Position event v2: the Protobuf encoding of position event v1\n// (position-event.v1.schema.json). Same fields and meaning; v2 is smaller and\n// typed on the wire. On Kafka/Redpanda it is framed in the Confluent wire format\n// (magic byte 0, schema id, message index) and registered under the topic's\n// `<topic>-value` subject with BACKWARD compatibility.\n//\n// Evolution rules (the registry enforces most of them):\n// - never change a field's number or type, never reuse a removed number;\n// - add fields as `optional` with a new number;\n// - add enum values at the end; 0 stays UNSPECIFIED.\nsyntax = \"proto3\";\n\npackage bayt.position.v2;\n\nenum AssetType {\n  ASSET_TYPE_UNSPECIFIED = 0;\n  ASSET_TYPE_VEHICLE = 1;\n  ASSET_TYPE_AIRCRAFT = 2;\n  ASSET_TYPE_VESSEL = 3;\n  ASSET_TYPE_PERSON = 4;\n  ASSET_TYPE_OTHER = 5;\n}\n\nmessage PositionEvent {\n  // Unique per fix; used for tracing and de-duplication.\n  string event_id = 1;\n  // Ingestion channel, a lowercase slug: opensky, aisstream, fleet-mqtt, sim.\n  string source = 2;\n  // The source's own id: ICAO24, MMSI, IMEI, plate.\n  string external_id = 3;\n  AssetType asset_type = 4;\n  optional string callsign = 5;\n  // Time of the fix (not of ingestion), milliseconds since the Unix epoch (UTC).\n  int64 ts_unix_ms = 6;\n  double lat = 7;\n  double lon = 8;\n  optional double speed_mps = 9;\n  // Degrees clockwise from true north, 0..360.\n  optional double heading_deg = 10;\n  // Metres above mean sea level when known.\n  optional double altitude_m = 11;\n  optional double accuracy_m = 12;\n  optional double battery_pct = 13;\n  // Signature from the edge device.\n  optional string signature = 14;\n  // Slow-changing asset attributes as a JSON object (v1's asset_metadata).\n  optional string asset_metadata_json = 15;\n}\n";

const root = protobuf.parse(POSITION_EVENT_V2_PROTO, { keepCase: true }).root;
const Message = root.lookupType(POSITION_EVENT_V2_MESSAGE);

const ENUM_PREFIX = "ASSET_TYPE_";
const toEnum = (t: AssetType): number => ASSET_TYPES.indexOf(t) + 1;
const fromEnum = (n: number): AssetType | undefined => ASSET_TYPES[n - 1];

const OPTIONAL_NUMBERS = [
  "speed_mps",
  "heading_deg",
  "altitude_m",
  "accuracy_m",
  "battery_pct",
] as const;
const OPTIONAL_STRINGS = ["callsign", "signature"] as const;

/** Encodes a (valid) position event as v2 Protobuf bytes, without any framing. */
export function encodePositionEventV2(event: PositionEvent): Uint8Array {
  const msg: Record<string, unknown> = {
    event_id: event.event_id,
    source: event.source,
    external_id: event.external_id,
    asset_type: toEnum(event.asset_type),
    ts_unix_ms: Date.parse(event.ts),
    lat: event.lat,
    lon: event.lon,
  };
  for (const k of OPTIONAL_NUMBERS) if (event[k] != null) msg[k] = event[k];
  for (const k of OPTIONAL_STRINGS) if (event[k] != null) msg[k] = event[k];
  if (event.asset_metadata !== undefined)
    msg.asset_metadata_json = JSON.stringify(event.asset_metadata);
  return Message.encode(Message.fromObject(msg)).finish();
}

/** Decodes v2 Protobuf bytes (no framing) and validates the result as a position event. */
export function decodePositionEventV2(bytes: Uint8Array | null | undefined): PositionEventResult {
  if (!bytes || bytes.length === 0) return { ok: false, error: "(root): empty message" };
  let raw: Record<string, unknown>;
  try {
    raw = Message.toObject(Message.decode(bytes), { longs: Number, enums: Number }) as Record<
      string,
      unknown
    >;
  } catch (error) {
    return { ok: false, error: `(root): invalid Protobuf: ${(error as Error).message}` };
  }
  const assetType = fromEnum(Number(raw.asset_type ?? 0));
  const tsMs = Number(raw.ts_unix_ms ?? 0);
  const event: Record<string, unknown> = {
    schema_version: 1,
    event_id: raw.event_id ?? "",
    source: raw.source ?? "",
    external_id: raw.external_id ?? "",
    asset_type: assetType ?? `${ENUM_PREFIX}UNSPECIFIED`,
    ts: Number.isFinite(tsMs) && tsMs > 0 ? new Date(tsMs).toISOString() : "",
    lat: raw.lat ?? 0,
    lon: raw.lon ?? 0,
  };
  for (const k of OPTIONAL_NUMBERS) if (raw[k] != null) event[k] = raw[k];
  for (const k of OPTIONAL_STRINGS) if (raw[k] != null) event[k] = raw[k];
  if (typeof raw.asset_metadata_json === "string") {
    try {
      event.asset_metadata = JSON.parse(raw.asset_metadata_json);
    } catch {
      return { ok: false, error: "asset_metadata_json: invalid JSON" };
    }
  }
  return parsePositionEvent(event);
}
