/**
 * Display helpers for tracks on a map or in a side panel, merged from Ibn
 * Majid's `web/src/format.ts` and Nizam al-Mulk's `lib/aircraft.ts`. Pure
 * functions, safe in the browser and on the server.
 */

export const KNOTS_PER_MPS = 1.943_844;
export const FEET_PER_M = 3.280_84;
export const FPM_PER_MPS = 196.850_4;

/** Shown for a missing value. */
export const MISSING = "–";

const has = (v: number | null | undefined): v is number =>
  typeof v === "number" && Number.isFinite(v);

/** `12,500 ft` from metres. */
export function formatAltitude(metres: number | null | undefined, placeholder = MISSING): string {
  if (!has(metres)) return placeholder;
  return `${Math.round(metres * FEET_PER_M).toLocaleString("en-US")} ft`;
}

/** `245 kt` from m/s. Negative speeds are treated as missing. */
export function formatSpeed(mps: number | null | undefined, placeholder = MISSING): string {
  if (!has(mps) || mps < 0) return placeholder;
  return `${Math.round(mps * KNOTS_PER_MPS)} kt`;
}

/** `+1,200 ft/min` from m/s. */
export function formatVerticalRate(mps: number | null | undefined, placeholder = MISSING): string {
  if (!has(mps)) return placeholder;
  const fpm = Math.round(mps * FPM_PER_MPS);
  return `${fpm > 0 ? "+" : ""}${fpm.toLocaleString("en-US")} ft/min`;
}

/** `045°` from degrees. */
export function formatHeading(degrees: number | null | undefined, placeholder = MISSING): string {
  if (!has(degrees)) return placeholder;
  const whole = ((Math.round(degrees) % 360) + 360) % 360;
  return `${String(whole).padStart(3, "0")}°`;
}

/** `40.6413° N, 73.7781° W`. */
export function formatCoord(lat: number, lon: number, digits = 4): string {
  const ns = lat >= 0 ? "N" : "S";
  const ew = lon >= 0 ? "E" : "W";
  return `${Math.abs(lat).toFixed(digits)}° ${ns}, ${Math.abs(lon).toFixed(digits)}° ${ew}`;
}

/** `12 s ago`, `5 min ago`, `3 h ago`. */
export function formatAge(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  return `${Math.floor(m / 60)} h ago`;
}

/** What to call a track: its callsign without padding, else its id. */
export function trackLabel(track: { callsign?: string | null; id: string }): string {
  return track.callsign?.trim() || track.id;
}

/**
 * Altitude colour ramp in metres (amber low, teal mid, blue high, violet
 * very high), as stops for a MapLibre `interpolate` expression or a deck.gl
 * colour scale. Use {@link GROUND_COLOR} on the ground or when unknown.
 */
export const ALTITUDE_COLOR_STOPS: readonly (readonly [metres: number, color: string])[] = [
  [0, "#ffd166"],
  [3000, "#06d6a0"],
  [9000, "#4cc9f0"],
  [12000, "#b388ff"],
];
export const GROUND_COLOR = "#8d99ae";

/** The ramp's colour for an altitude, as `#rrggbb`, interpolated linearly between stops. */
export function altitudeColor(metres: number | null | undefined, onGround = false): string {
  if (onGround || !has(metres) || metres < 0) return GROUND_COLOR;
  const stops = ALTITUDE_COLOR_STOPS;
  const first = stops[0]!;
  const last = stops[stops.length - 1]!;
  if (metres <= first[0]) return first[1];
  if (metres >= last[0]) return last[1];
  for (let i = 1; i < stops.length; i++) {
    const [m1, c1] = stops[i]!;
    const [m0, c0] = stops[i - 1]!;
    if (metres <= m1) return mixHex(c0, c1, (metres - m0) / (m1 - m0));
  }
  return last[1];
}

/** The same colour as `[r, g, b, a]`, for deck.gl. */
export function altitudeRgba(
  metres: number | null | undefined,
  onGround = false,
  alpha = 255,
): [number, number, number, number] {
  const [r, g, b] = hexToRgb(altitudeColor(metres, onGround));
  return [r, g, b, alpha];
}

/** The ramp as a MapLibre expression over feature properties `altitudeM` and `onGround`. */
export function altitudeColorExpression(altitudeProp = "altitudeM", onGroundProp = "onGround") {
  return [
    "case",
    ["any", ["==", ["get", onGroundProp], true], ["<", ["coalesce", ["get", altitudeProp], -1], 0]],
    GROUND_COLOR,
    ["interpolate", ["linear"], ["get", altitudeProp], ...ALTITUDE_COLOR_STOPS.flat()],
  ] as const;
}

function hexToRgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mixHex(a: string, b: string, t: number): string {
  const [r0, g0, b0] = hexToRgb(a);
  const [r1, g1, b1] = hexToRgb(b);
  const mix = (x: number, y: number) => Math.round(x + (y - x) * t);
  return `#${[mix(r0, r1), mix(g0, g1), mix(b0, b1)].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}
