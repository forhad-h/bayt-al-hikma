/**
 * Geographic primitives shared by every platform: one bounding-box shape,
 * great-circle distance and dead reckoning.
 *
 * Coordinates are always named (`lat`, `lon`) or in GeoJSON order
 * (`[lon, lat]`), never in a bare tuple whose order is easy to get wrong.
 */

/** Thrown when a coordinate, box or distance cannot be used. */
export class GeoInputError extends RangeError {
  override readonly name = "GeoInputError";
}

/** A WGS84 position in decimal degrees. */
export interface LatLon {
  readonly lat: number;
  readonly lon: number;
}

/**
 * A WGS84 bounding box. When `minLon > maxLon` the box crosses the
 * antimeridian, which is what a map shows when it is panned across 180°.
 */
export interface BBox {
  readonly minLon: number;
  readonly minLat: number;
  readonly maxLon: number;
  readonly maxLat: number;
}

/** OpenSky's `lamin/lomin/lamax/lomax` query parameters. */
export interface OpenSkyBox {
  readonly lamin: number;
  readonly lomin: number;
  readonly lamax: number;
  readonly lomax: number;
}

/** The text orders a box can be written in. */
export type BBoxOrder =
  /** `minLon,minLat,maxLon,maxLat`: GeoJSON, OGC and most map APIs. */
  | "lonlat"
  /** `minLat,minLon,maxLat,maxLon`: OpenSky's `lamin,lomin,lamax,lomax`. */
  | "latlon";

export type BBoxResult =
  { readonly ok: true; readonly bbox: BBox } | { readonly ok: false; readonly error: string };

const NUMBER = /^[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/;

/**
 * Parses a box from text without throwing. `order` defaults to `"lonlat"`.
 * A box across the antimeridian (minLon > maxLon) is accepted unless
 * `allowAntimeridian` is false.
 */
export function safeParseBBox(
  text: string,
  options: { order?: BBoxOrder; allowAntimeridian?: boolean } = {},
): BBoxResult {
  const order = options.order ?? "lonlat";
  const allowAntimeridian = options.allowAntimeridian ?? true;
  const expected =
    order === "lonlat" ? "minLon,minLat,maxLon,maxLat" : "minLat,minLon,maxLat,maxLon";
  const parts = String(text)
    .split(",")
    .map((part) => part.trim());
  if (parts.length !== 4 || parts.some((part) => !NUMBER.test(part))) {
    return { ok: false, error: `bbox must be four numbers: ${expected}` };
  }
  const [a, b, c, d] = parts.map(Number) as [number, number, number, number];
  const bbox: BBox =
    order === "lonlat"
      ? { minLon: a, minLat: b, maxLon: c, maxLat: d }
      : { minLat: a, minLon: b, maxLat: c, maxLon: d };
  const error = bboxError(bbox, allowAntimeridian);
  return error === null ? { ok: true, bbox } : { ok: false, error };
}

/** Like {@link safeParseBBox}, but throws a {@link GeoInputError}. */
export function parseBBox(
  text: string,
  options: { order?: BBoxOrder; allowAntimeridian?: boolean } = {},
): BBox {
  const result = safeParseBBox(text, options);
  if (!result.ok) throw new GeoInputError(`${result.error}, got ${JSON.stringify(text)}`);
  return result.bbox;
}

/** Why a box is unusable, or null when it is fine. */
export function bboxError(bbox: BBox, allowAntimeridian = true): string | null {
  const { minLon, minLat, maxLon, maxLat } = bbox;
  if (![minLon, minLat, maxLon, maxLat].every(Number.isFinite)) {
    return "bbox values must be finite numbers";
  }
  if ([minLon, maxLon].some((v) => v < -180 || v > 180)) {
    return "bbox longitudes must be within -180..180";
  }
  if ([minLat, maxLat].some((v) => v < -90 || v > 90)) {
    return "bbox latitudes must be within -90..90";
  }
  if (minLat >= maxLat) return "bbox minLat must be below maxLat";
  if (minLon === maxLon) return "bbox minLon and maxLon must differ";
  if (minLon > maxLon && !allowAntimeridian) return "bbox minLon must be below maxLon";
  return null;
}

/** True when the box crosses the antimeridian. */
export function crossesAntimeridian(bbox: BBox): boolean {
  return bbox.minLon > bbox.maxLon;
}

/** Splits a box that crosses the antimeridian into the two boxes either side of it. */
export function splitAntimeridian(bbox: BBox): BBox[] {
  if (!crossesAntimeridian(bbox)) return [bbox];
  return [
    { minLon: bbox.minLon, minLat: bbox.minLat, maxLon: 180, maxLat: bbox.maxLat },
    { minLon: -180, minLat: bbox.minLat, maxLon: bbox.maxLon, maxLat: bbox.maxLat },
  ];
}

/** True when the point lies in the box (edges included), honouring a box across 180°. */
export function bboxContains(bbox: BBox, point: LatLon): boolean {
  const { lat, lon } = point;
  if (lat < bbox.minLat || lat > bbox.maxLat) return false;
  return crossesAntimeridian(bbox)
    ? lon >= bbox.minLon || lon <= bbox.maxLon
    : lon >= bbox.minLon && lon <= bbox.maxLon;
}

/** Width of the box in degrees of longitude, across the antimeridian when it crosses. */
export function bboxWidthDeg(bbox: BBox): number {
  return crossesAntimeridian(bbox) ? 360 - bbox.minLon + bbox.maxLon : bbox.maxLon - bbox.minLon;
}

/** Area in square degrees, the unit OpenSky prices `/states/all` in. */
export function bboxAreaSqDeg(bbox: BBox): number {
  return bboxWidthDeg(bbox) * (bbox.maxLat - bbox.minLat);
}

/** The middle of the box, across the antimeridian when it crosses. */
export function bboxCenter(bbox: BBox): LatLon {
  const lon = normalizeLon(bbox.minLon + bboxWidthDeg(bbox) / 2);
  return { lat: (bbox.minLat + bbox.maxLat) / 2, lon };
}

/** A box as OpenSky's query parameters. OpenSky cannot take a box across 180°: split it first. */
export function toOpenSkyBox(bbox: BBox): OpenSkyBox {
  if (crossesAntimeridian(bbox)) {
    throw new GeoInputError(
      "OpenSky cannot query across the antimeridian: splitAntimeridian first",
    );
  }
  return { lamin: bbox.minLat, lomin: bbox.minLon, lamax: bbox.maxLat, lomax: bbox.maxLon };
}

/** OpenSky's query parameters as a box. */
export function fromOpenSkyBox(box: OpenSkyBox): BBox {
  return { minLon: box.lomin, minLat: box.lamin, maxLon: box.lomax, maxLat: box.lamax };
}

/** Mean Earth radius (IUGG), metres. */
export const EARTH_RADIUS_M = 6_371_008.8;

const toRad = (deg: number) => (deg * Math.PI) / 180;
const toDeg = (rad: number) => (rad * 180) / Math.PI;

/** A longitude folded into -180..180. */
export function normalizeLon(lon: number): number {
  const folded = ((((lon + 180) % 360) + 360) % 360) - 180;
  return folded === -180 && lon > 0 ? 180 : folded;
}

/** Great-circle distance between two points, metres. */
export function haversineM(a: LatLon, b: LatLon): number {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing from `a` to `b`, degrees clockwise from north (0..360). */
export function bearingDeg(a: LatLon, b: LatLon): number {
  const φ1 = toRad(a.lat);
  const φ2 = toRad(b.lat);
  const Δλ = toRad(b.lon - a.lon);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/** The point `distanceM` from `start` along the great circle at `bearing` degrees. */
export function destinationPoint(start: LatLon, bearing: number, distanceM: number): LatLon {
  if (![start.lat, start.lon, bearing, distanceM].every(Number.isFinite)) {
    throw new GeoInputError("destinationPoint needs finite numbers");
  }
  const δ = distanceM / EARTH_RADIUS_M;
  const θ = toRad(bearing);
  const φ1 = toRad(start.lat);
  const λ1 = toRad(start.lon);
  const sinφ2 = Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ);
  const φ2 = Math.asin(Math.max(-1, Math.min(1, sinφ2)));
  const λ2 =
    λ1 + Math.atan2(Math.sin(θ) * Math.sin(δ) * Math.cos(φ1), Math.cos(δ) - Math.sin(φ1) * sinφ2);
  return { lat: toDeg(φ2), lon: normalizeLon(toDeg(λ2)) };
}

/** A last fix with what dead reckoning needs. */
export interface Fix extends LatLon {
  /** Ground speed, m/s. */
  readonly speedMps: number | null;
  /** Course over ground, degrees clockwise from north. */
  readonly headingDeg: number | null;
}

/**
 * Where an asset is `seconds` after its fix, moving along its heading at its
 * speed (great-circle). A fix without speed or heading, or with a speed of 0
 * or less, stays put; `seconds` is clamped to `0..maxSeconds` so a stale fix
 * stops rather than flying on.
 */
export function deadReckon(fix: Fix, seconds: number, maxSeconds = Infinity): LatLon {
  const { speedMps, headingDeg } = fix;
  const dt = Math.min(Math.max(0, seconds), maxSeconds);
  if (
    speedMps === null ||
    headingDeg === null ||
    !(speedMps > 0) ||
    !Number.isFinite(dt) ||
    dt === 0
  ) {
    return { lat: fix.lat, lon: fix.lon };
  }
  return destinationPoint(fix, headingDeg, speedMps * dt);
}

/**
 * Linear interpolation between two timed fixes along the great circle, for
 * playback between sparse reports. `t` outside `[a.t, b.t]` clamps to the ends.
 */
export function interpolate(
  a: LatLon & { readonly t: number },
  b: LatLon & { readonly t: number },
  t: number,
): LatLon {
  if (b.t <= a.t || t <= a.t) return { lat: a.lat, lon: a.lon };
  if (t >= b.t) return { lat: b.lat, lon: b.lon };
  const distance = haversineM(a, b);
  if (distance === 0) return { lat: a.lat, lon: a.lon };
  return destinationPoint(a, bearingDeg(a, b), (distance * (t - a.t)) / (b.t - a.t));
}

/**
 * A circle holding the whole box (one side of the antimeridian), for radius
 * searches such as Redis GEOSEARCH. Points along every edge are measured,
 * since on a sphere the farthest point from the centre is not always a
 * corner. The radius is padded; filter the results by the exact box after.
 */
export function enclosingCircle(bbox: BBox): LatLon & { readonly radiusM: number } {
  if (crossesAntimeridian(bbox)) {
    throw new GeoInputError("split a box across the antimeridian first");
  }
  const center = bboxCenter(bbox);
  let radius = 0;
  const steps = 8;
  for (let i = 0; i <= steps; i++) {
    const lon = bbox.minLon + ((bbox.maxLon - bbox.minLon) * i) / steps;
    const lat = bbox.minLat + ((bbox.maxLat - bbox.minLat) * i) / steps;
    radius = Math.max(
      radius,
      haversineM(center, { lat: bbox.minLat, lon }),
      haversineM(center, { lat: bbox.maxLat, lon }),
      haversineM(center, { lat, lon: bbox.minLon }),
      haversineM(center, { lat, lon: bbox.maxLon }),
    );
  }
  return { ...center, radiusM: radius * 1.01 + 1000 };
}

/** A GeoJSON position: `[longitude, latitude]` (RFC 7946 §3.1.1). */
export type GeoJsonPosition = [lon: number, lat: number];

/** A GeoJSON Polygon geometry (RFC 7946 §3.1.6). */
export interface GeoJsonPolygon {
  readonly type: "Polygon";
  readonly coordinates: GeoJsonPosition[][];
}

/**
 * True when an edge of the polygon spans more than 180° of longitude: read as
 * crossing the antimeridian (RFC 7946 §3.1.9 asks writers to split such shapes;
 * like H3, this module instead takes every edge as the shorter way round).
 */
export function polygonCrossesAntimeridian(polygon: GeoJsonPolygon): boolean {
  return polygon.coordinates.some((ring) =>
    ring.some((p, i) => i > 0 && Math.abs(p[0] - ring[i - 1]![0]) > 180),
  );
}

/** The same polygon with every longitude in -180..180 (input may use 0..360). */
export function normalizePolygon(polygon: GeoJsonPolygon): GeoJsonPolygon {
  return {
    type: "Polygon",
    coordinates: polygon.coordinates.map((ring) =>
      ring.map(([lon, lat]) => [normalizeLon(lon), lat] as GeoJsonPosition),
    ),
  };
}

/**
 * The polygon with longitudes shifted to 0..360 when it crosses the
 * antimeridian, so plain lon/lat geometry works on it; unchanged otherwise.
 */
export function unwrapPolygon(polygon: GeoJsonPolygon): GeoJsonPolygon {
  if (!polygonCrossesAntimeridian(polygon)) return polygon;
  return {
    type: "Polygon",
    coordinates: polygon.coordinates.map((ring) =>
      ring.map(([lon, lat]) => [lon < 0 ? lon + 360 : lon, lat] as GeoJsonPosition),
    ),
  };
}

/**
 * True when the point lies inside the polygon (outer ring minus holes), by
 * ray casting in plain lon/lat. Good for the small, non-polar shapes
 * geofences are; use PostGIS for exact geodesic answers. A polygon across the
 * antimeridian (an edge spanning more than 180°) is tested in 0..360.
 */
export function pointInPolygon(point: LatLon, polygon: GeoJsonPolygon): boolean {
  if (polygonCrossesAntimeridian(polygon)) {
    return pointInPolygon(
      { lat: point.lat, lon: point.lon < 0 ? point.lon + 360 : point.lon },
      unwrapPolygon(polygon),
    );
  }
  const [outer, ...holes] = polygon.coordinates;
  if (!outer || !inRing(point, outer)) return false;
  return !holes.some((hole) => inRing(point, hole));
}

function inRing({ lat, lon }: LatLon, ring: readonly GeoJsonPosition[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
