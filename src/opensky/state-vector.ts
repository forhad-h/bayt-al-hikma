/**
 * OpenSky state vectors: strict parsing and mapping to the shared position
 * event. Parsing is al-Idrisi's (Plan 04); the mapping rules are Ibn Majid's
 * and al-Idrisi's reconciled.
 *
 * `/states/all` answers `{ time, states }`, where each state is an array in
 * a fixed field order (OpenSky REST API docs, "State Vectors"). Indices 0–16
 * are always present; index 17 (`category`) only with `extended=1`.
 */
import { POSITION_EVENT_SCHEMA_VERSION, type PositionEvent } from "../contracts/position.js";

/** Field names in index order. */
export const STATE_VECTOR_FIELDS = [
  "icao24",
  "callsign",
  "origin_country",
  "time_position",
  "last_contact",
  "longitude",
  "latitude",
  "baro_altitude",
  "on_ground",
  "velocity",
  "true_track",
  "vertical_rate",
  "sensors",
  "geo_altitude",
  "squawk",
  "spi",
  "position_source",
  "category",
] as const;

/** Fields every state vector carries (all but `category`). */
const REQUIRED_FIELDS = 17;

/** One state vector with named fields. Nullable fields are null when OpenSky has no value. */
export interface StateVector {
  readonly icao24: string;
  readonly callsign: string | null;
  readonly origin_country: string;
  /** Unix seconds of the last position update. */
  readonly time_position: number | null;
  /** Unix seconds of the last message of any kind. */
  readonly last_contact: number;
  readonly longitude: number | null;
  readonly latitude: number | null;
  /** Barometric altitude, metres. */
  readonly baro_altitude: number | null;
  readonly on_ground: boolean;
  /** Ground speed, m/s. */
  readonly velocity: number | null;
  /** Degrees clockwise from north. */
  readonly true_track: number | null;
  /** m/s, positive when climbing. */
  readonly vertical_rate: number | null;
  readonly sensors: number[] | null;
  /** Geometric altitude, metres. */
  readonly geo_altitude: number | null;
  readonly squawk: string | null;
  readonly spi: boolean;
  /** 0 ADS-B, 1 ASTERIX, 2 MLAT, 3 FLARM. */
  readonly position_source: number;
  /** Aircraft category (0–20), only with `extended=1`. */
  readonly category: number | null;
}

/** The body of `GET /states/all`. */
export interface StatesResponse {
  /** Unix seconds the states are valid for. */
  readonly time: number;
  /** Raw state arrays; null when nothing is in the box. */
  readonly states: readonly unknown[][] | null;
}

/** Why a state vector was not stored. */
export type SkipReason = "malformed" | "no_position";

export type ParseResult =
  | { readonly ok: true; readonly state: StateVector }
  | { readonly ok: false; readonly reason: SkipReason };

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const numOrNull = (v: unknown): number | null | undefined =>
  v === null ? null : isNum(v) ? v : undefined;
const strOrNull = (v: unknown): string | null | undefined =>
  v === null ? null : typeof v === "string" ? v : undefined;

/** Checks the body's outer shape. Throws a `TypeError` naming what is wrong. */
export function parseStatesResponse(body: unknown): StatesResponse {
  if (typeof body !== "object" || body === null) {
    throw new TypeError("OpenSky response is not a JSON object");
  }
  const { time, states } = body as { time?: unknown; states?: unknown };
  if (!isNum(time)) throw new TypeError("OpenSky response has no numeric `time`");
  if (states !== null && !Array.isArray(states)) {
    throw new TypeError("OpenSky response `states` is neither an array nor null");
  }
  return { time, states: states as unknown[][] | null };
}

/** Validates one raw state array and names its fields. */
export function parseStateVector(raw: unknown): ParseResult {
  if (!Array.isArray(raw) || raw.length < REQUIRED_FIELDS)
    return { ok: false, reason: "malformed" };
  const icao24 = typeof raw[0] === "string" ? raw[0].trim().toLowerCase() : "";
  const callsign = strOrNull(raw[1]);
  const originCountry = raw[2];
  const timePosition = numOrNull(raw[3]);
  const lastContact = raw[4];
  const longitude = numOrNull(raw[5]);
  const latitude = numOrNull(raw[6]);
  const baroAltitude = numOrNull(raw[7]);
  const onGround = raw[8];
  const velocity = numOrNull(raw[9]);
  const trueTrack = numOrNull(raw[10]);
  const verticalRate = numOrNull(raw[11]);
  const sensors = raw[12];
  const geoAltitude = numOrNull(raw[13]);
  const squawk = strOrNull(raw[14]);
  const spi = raw[15];
  const positionSource = raw[16];
  const category = raw.length > REQUIRED_FIELDS ? numOrNull(raw[17]) : null;

  if (
    !/^[0-9a-f]{6}$/.test(icao24) ||
    callsign === undefined ||
    typeof originCountry !== "string" ||
    timePosition === undefined ||
    !isNum(lastContact) ||
    longitude === undefined ||
    latitude === undefined ||
    baroAltitude === undefined ||
    typeof onGround !== "boolean" ||
    velocity === undefined ||
    trueTrack === undefined ||
    verticalRate === undefined ||
    !(sensors === null || (Array.isArray(sensors) && sensors.every(isNum))) ||
    geoAltitude === undefined ||
    squawk === undefined ||
    typeof spi !== "boolean" ||
    !isNum(positionSource) ||
    category === undefined
  ) {
    return { ok: false, reason: "malformed" };
  }
  if (
    longitude === null ||
    latitude === null ||
    Math.abs(latitude) > 90 ||
    Math.abs(longitude) > 180
  ) {
    return { ok: false, reason: "no_position" };
  }
  return {
    ok: true,
    state: {
      icao24,
      callsign,
      origin_country: originCountry,
      time_position: timePosition,
      last_contact: lastContact,
      longitude,
      latitude,
      baro_altitude: baroAltitude,
      on_ground: onGround,
      velocity,
      true_track: trueTrack,
      vertical_rate: verticalRate,
      sensors: sensors as number[] | null,
      geo_altitude: geoAltitude,
      squawk,
      spi,
      position_source: positionSource,
      category,
    },
  };
}

/** Unix seconds of the state's position: `time_position`, else `last_contact`. */
export function positionTime(state: StateVector): number {
  return state.time_position ?? state.last_contact;
}

export interface ParsedStates {
  /** Valid states with a position, one per aircraft (the newest when OpenSky repeats one). */
  readonly states: StateVector[];
  readonly skipped: Record<SkipReason, number>;
  /** Vectors dropped because the same aircraft appeared again in the response. */
  readonly duplicates: number;
}

/**
 * Parses every state in a response. Malformed and position-less states are
 * counted, not thrown, so one bad row never loses the rest. When an aircraft
 * appears twice, the one with the newer position wins.
 */
export function parseStates(response: StatesResponse): ParsedStates {
  const skipped: Record<SkipReason, number> = { malformed: 0, no_position: 0 };
  const byAircraft = new Map<string, StateVector>();
  let duplicates = 0;
  for (const raw of response.states ?? []) {
    const result = parseStateVector(raw);
    if (!result.ok) {
      skipped[result.reason] += 1;
      continue;
    }
    const existing = byAircraft.get(result.state.icao24);
    if (existing) {
      duplicates += 1;
      if (positionTime(existing) >= positionTime(result.state)) continue;
    }
    byAircraft.set(result.state.icao24, result.state);
  }
  return { states: [...byAircraft.values()], skipped, duplicates };
}

/** The state vector with its field names, for a `raw_payload` column. */
export function stateVectorRecord(state: StateVector): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  for (const field of STATE_VECTOR_FIELDS) {
    if (field === "category" && state.category === null) continue;
    raw[field] = state[field];
  }
  return raw;
}

export interface ToPositionEventOptions {
  /** `source` of the event; default `opensky`. */
  readonly source?: string;
  /**
   * Which altitude to prefer when both are known. Default `"baro"`
   * (barometric, what ATC and most displays use); the other fills a gap.
   */
  readonly altitude?: "baro" | "geo";
  /**
   * When OpenSky has no position time (no position report in the last 15 s),
   * the position may be stale. By default such a state maps to null; set this
   * to stamp it with `last_contact` instead.
   */
  readonly fallbackToLastContact?: boolean;
}

/**
 * Maps a state vector to a position event (v1):
 *
 * | Event field | From |
 * |---|---|
 * | `external_id` | `icao24`, lowercase |
 * | `event_id` | `source:icao24:time` |
 * | `callsign` | `callsign` without OpenSky's space padding; null if blank |
 * | `ts` | `time_position` (or `last_contact`, see options), ISO-8601 UTC |
 * | `altitude_m` | `baro_altitude`, else `geo_altitude` (see options) |
 * | `speed_mps` | `velocity`, null when negative |
 * | `heading_deg` | `true_track`, null outside 0..360 |
 * | `asset_metadata` | `origin_country`, plus `category` when present |
 *
 * Returns null when the state has no usable position or time.
 */
export function toPositionEvent(
  state: StateVector,
  options: ToPositionEventOptions = {},
): PositionEvent | null {
  const source = options.source ?? "opensky";
  const time = options.fallbackToLastContact ? positionTime(state) : state.time_position;
  if (time === null || state.latitude === null || state.longitude === null) return null;
  const [first, second] =
    options.altitude === "geo"
      ? [state.geo_altitude, state.baro_altitude]
      : [state.baro_altitude, state.geo_altitude];
  const metadata: Record<string, unknown> = { origin_country: state.origin_country };
  if (state.category !== null) metadata["category"] = state.category;
  return {
    schema_version: POSITION_EVENT_SCHEMA_VERSION,
    event_id: `${source}:${state.icao24}:${time}`,
    source,
    external_id: state.icao24,
    asset_type: "aircraft",
    callsign: state.callsign?.trim() || null,
    ts: new Date(time * 1000).toISOString(),
    lat: state.latitude,
    lon: state.longitude,
    speed_mps: state.velocity !== null && state.velocity >= 0 ? state.velocity : null,
    heading_deg:
      state.true_track !== null && state.true_track >= 0 && state.true_track <= 360
        ? state.true_track
        : null,
    altitude_m: first ?? second ?? null,
    asset_metadata: metadata,
  };
}

/** Parses a whole response and maps every usable state to a position event. */
export function statesToPositionEvents(
  response: StatesResponse,
  options: ToPositionEventOptions = {},
): PositionEvent[] {
  return parseStates(response).states.flatMap((state) => {
    const event = toPositionEvent(state, options);
    return event ? [event] : [];
  });
}
