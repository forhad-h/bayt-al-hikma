/**
 * Which geofences hold a point? An H3 prefilter, then an exact
 * point-in-polygon test (`h3.polygonCovering` + `geo.pointInPolygon`).
 *
 * Each geofence carries a conservative covering at its own resolution
 * (`coveringFor`); the index maps every covering cell to its geofences, so a
 * point costs one cell lookup per resolution in use plus an exact test for
 * the few candidates. Pure and in memory.
 *
 * Built for al-Idrisi Plan 11 (geofences) and Plan 12 (alerts); Ibn Majid
 * Plan 09 and Nizam al-Mulk Plan 08 reuse it. Store `covering.cells` (as
 * BIGINT with `cellToBigInt`) and `covering.resolution` next to the polygon
 * so the index can be rebuilt without recomputing the covering.
 */
import { pointInPolygon, unwrapPolygon, type GeoJsonPolygon, type LatLon } from "../geo/index.js";
import { latLngToCell, polygonCovering, type H3Cell } from "../h3/index.js";

/** The finest resolution a covering uses (city-block scale, as `tracks.h3_cell`). */
export const MAX_COVERING_RESOLUTION = 7;
/** A covering is coarsened until it fits in this many cells. */
export const MAX_COVERING_CELLS = 10_000;

export interface Covering {
  readonly resolution: number;
  readonly cells: readonly H3Cell[];
}

/** Mean H3 cell area at resolution 7, km² (each coarser step is about 7×). */
const RES7_CELL_KM2 = 5.16;

/** Rough area of the polygon's bounding box, km². */
function bboxAreaKm2(polygon: GeoJsonPolygon): number {
  // Across the antimeridian, measure in 0..360 so the box isn't the whole world.
  const ring = unwrapPolygon(polygon).coordinates[0] ?? [];
  const lons = ring.map((p) => p[0]);
  const lats = ring.map((p) => p[1]);
  const midLat = ((Math.min(...lats) + Math.max(...lats)) / 2) * (Math.PI / 180);
  return (
    (Math.max(...lats) - Math.min(...lats)) *
    111.2 *
    (Math.max(...lons) - Math.min(...lons)) *
    111.2 *
    Math.cos(midLat)
  );
}

/**
 * The finest covering (resolution ≤ 7) with at most `MAX_COVERING_CELLS`
 * cells. The bounding box's area picks the starting resolution, so a
 * continent-sized polygon never computes millions of resolution-7 cells.
 */
export function coveringFor(polygon: GeoJsonPolygon): Covering {
  const area = bboxAreaKm2(polygon);
  let resolution = MAX_COVERING_RESOLUTION;
  while (
    resolution > 0 &&
    area / (RES7_CELL_KM2 * 7 ** (7 - resolution)) > MAX_COVERING_CELLS / 2
  ) {
    resolution -= 1;
  }
  for (; resolution >= 0; resolution -= 1) {
    const cells = polygonCovering(polygon, resolution);
    if (cells.length <= MAX_COVERING_CELLS || resolution === 0) return { resolution, cells };
  }
  /* c8 ignore next */
  throw new Error("unreachable");
}

export interface IndexedGeofence {
  readonly id: string;
  readonly polygon: GeoJsonPolygon;
  readonly covering: Covering;
}

export class GeofenceIndex {
  /** resolution → cell → geofences whose covering holds the cell. */
  private readonly byCell = new Map<number, Map<H3Cell, IndexedGeofence[]>>();

  constructor(geofences: Iterable<IndexedGeofence>) {
    for (const g of geofences) {
      let cells = this.byCell.get(g.covering.resolution);
      if (!cells) {
        cells = new Map();
        this.byCell.set(g.covering.resolution, cells);
      }
      for (const cell of g.covering.cells) {
        const list = cells.get(cell);
        if (list) list.push(g);
        else cells.set(cell, [g]);
      }
    }
  }

  /** Ids of the geofences that hold the point (boundary per `pointInPolygon`). */
  containing(point: LatLon): string[] {
    const out: string[] = [];
    for (const [resolution, cells] of this.byCell) {
      const candidates = cells.get(latLngToCell(point.lat, point.lon, resolution));
      if (!candidates) continue;
      for (const g of candidates) if (pointInPolygon(point, g.polygon)) out.push(g.id);
    }
    return out;
  }

  /** For each geofence id, the keys of the points inside it. */
  occupancy<K>(points: Iterable<{ readonly key: K } & LatLon>): Map<string, K[]> {
    const out = new Map<string, K[]>();
    for (const p of points) {
      for (const id of this.containing(p)) {
        const list = out.get(id);
        if (list) list.push(p.key);
        else out.set(id, [p.key]);
      }
    }
    return out;
  }
}
