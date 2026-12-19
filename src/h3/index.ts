/**
 * H3 hexagonal indexing helpers, first built as al-Idrisi's `@idrisi/h3`
 * (Plan 01) and shared here so every platform computes cells the same way.
 *
 * A thin, validated layer over `h3-js` that speaks the platform's vocabulary:
 * coordinates are `{ lat, lon }` objects (never bare tuples whose order is
 * easy to get wrong), boundaries are GeoJSON, and cells convert losslessly to
 * the `BIGINT` that `tracks.h3_cell` (al-Idrisi) and `telemetry.h3_cell`
 * (Ibn Majid) store. The BIGINT equals h3-pg's `h3_lat_lng_to_cell(...)::bigint`.
 *
 * Every function validates its input and throws {@link H3InputError} on bad
 * values, so a malformed coordinate or cell id fails loudly at the boundary
 * instead of becoming a silently wrong row.
 */
import {
  cellToBoundary as h3CellToBoundary,
  cellToChildren as h3CellToChildren,
  cellToParent as h3CellToParent,
  polygonToCells as h3PolygonToCells,
  cellToLatLng as h3CellToLatLng,
  compactCells as h3CompactCells,
  getResolution as h3GetResolution,
  gridDisk,
  isValidCell as h3IsValidCell,
  latLngToCell as h3LatLngToCell,
  uncompactCells as h3UncompactCells,
} from "h3-js";

/** An H3 cell index in its canonical form: 15 lowercase hex characters. */
export type H3Cell = string;

import type { GeoJsonPolygon, GeoJsonPosition, LatLon } from "../geo/index.js";

export type { GeoJsonPolygon, GeoJsonPosition, LatLon };

/**
 * Default resolution: 7 (average hexagon ≈ 5.16 km², edge ≈ 1.4 km), the
 * city-block scale al-Idrisi indexes tracks at. Ibn Majid stores resolution 8;
 * pass the resolution explicitly where a column fixes it. To compare cells
 * across platforms, recompute from lat/lon at one resolution: a point's cell
 * at 8 does not always have the point's cell at 7 as its parent, because H3
 * children only approximately tile their parent.
 */
export const DEFAULT_RESOLUTION = 7;

/** Finest resolution H3 supports. */
export const MAX_RESOLUTION = 15;

/** Thrown when a helper receives a coordinate, cell, resolution or k it cannot use. */
export class H3InputError extends RangeError {
  override readonly name = "H3InputError";
}

function assertResolution(resolution: number): void {
  if (!Number.isInteger(resolution) || resolution < 0 || resolution > MAX_RESOLUTION) {
    throw new H3InputError(
      `H3 resolution must be an integer from 0 to ${MAX_RESOLUTION}, got ${String(resolution)}`,
    );
  }
}

function assertCell(cell: H3Cell): void {
  if (typeof cell !== "string" || !h3IsValidCell(cell)) {
    throw new H3InputError(`Not a valid H3 cell: ${JSON.stringify(cell)}`);
  }
}

/** True if `cell` is a valid H3 cell index. Never throws. */
export function isValidCell(cell: unknown): cell is H3Cell {
  return typeof cell === "string" && h3IsValidCell(cell);
}

/** The resolution (0–15) of a cell. */
export function getResolution(cell: H3Cell): number {
  assertCell(cell);
  return h3GetResolution(cell);
}

/**
 * The cell containing a point.
 *
 * @param lat latitude in degrees, −90 to 90
 * @param lon longitude in degrees, −180 to 180
 * @param resolution 0 (coarsest) to 15 (finest); defaults to {@link DEFAULT_RESOLUTION}
 */
export function latLngToCell(
  lat: number,
  lon: number,
  resolution: number = DEFAULT_RESOLUTION,
): H3Cell {
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
    throw new H3InputError(`Latitude must be a finite number from -90 to 90, got ${String(lat)}`);
  }
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw new H3InputError(
      `Longitude must be a finite number from -180 to 180, got ${String(lon)}`,
    );
  }
  assertResolution(resolution);
  return h3LatLngToCell(lat, lon, resolution);
}

/** The center point of a cell. */
export function cellToLatLng(cell: H3Cell): LatLon {
  assertCell(cell);
  const [lat, lon] = h3CellToLatLng(cell);
  return { lat, lon };
}

/**
 * The cell's outline as a closed GeoJSON Polygon: positions are
 * `[lon, lat]`, the ring is counter-clockwise, and its last position repeats
 * the first. Hexagons have 7 positions; pentagons and some distorted cells
 * have more.
 *
 * Cells that straddle the antimeridian are returned as-is (longitudes jump
 * between ±180); split them before handing them to a renderer that cannot
 * cope.
 */
export function cellToBoundary(cell: H3Cell): GeoJsonPolygon {
  assertCell(cell);
  const ring = h3CellToBoundary(cell, true).map(([lon, lat]): GeoJsonPosition => [lon, lat]);
  return { type: "Polygon", coordinates: [ring] };
}

/**
 * Replaces every complete set of sibling cells with their parent, repeatedly,
 * producing the smallest set that covers the same area. Duplicates are
 * removed first. The input must all share one resolution.
 */
export function compactCells(cells: readonly H3Cell[]): H3Cell[] {
  const unique = [...new Set(cells)];
  const first = unique[0];
  if (first === undefined) return [];
  unique.forEach(assertCell);
  const resolution = h3GetResolution(first);
  if (unique.some((cell) => h3GetResolution(cell) !== resolution)) {
    throw new H3InputError("compactCells needs cells that all share one resolution");
  }
  return h3CompactCells(unique);
}

/**
 * Expands a (possibly compacted) set of cells to every descendant at
 * `resolution`. Each input cell must be at `resolution` or coarser.
 * The inverse of {@link compactCells}.
 */
export function uncompactCells(cells: readonly H3Cell[], resolution: number): H3Cell[] {
  assertResolution(resolution);
  if (cells.length === 0) return [];
  cells.forEach(assertCell);
  const tooFine = cells.find((cell) => h3GetResolution(cell) > resolution);
  if (tooFine !== undefined) {
    throw new H3InputError(
      `Cell ${tooFine} is finer than the target resolution ${String(resolution)}`,
    );
  }
  return h3UncompactCells([...cells], resolution);
}

/**
 * Every cell within `k` grid steps of `cell`, including `cell` itself.
 * Away from the 12 pentagons this is 3k² + 3k + 1 cells; near a pentagon
 * it is fewer.
 */
export function kRing(cell: H3Cell, k: number): H3Cell[] {
  assertCell(cell);
  if (!Number.isInteger(k) || k < 0) {
    throw new H3InputError(`k must be a non-negative integer, got ${String(k)}`);
  }
  return gridDisk(cell, k);
}

/**
 * A cell as the 64-bit integer stored in `tracks.h3_cell BIGINT`. H3 keeps
 * the top bit of every index at 0, so the value always fits a signed BIGINT.
 */
export function cellToBigInt(cell: H3Cell): bigint {
  assertCell(cell);
  return BigInt(`0x${cell}`);
}

/** The inverse of {@link cellToBigInt}: a `BIGINT` column value back to a cell. */
export function bigIntToCell(value: bigint): H3Cell {
  if (typeof value !== "bigint" || value < 0n) {
    throw new H3InputError(`Not a valid H3 cell integer: ${String(value)}`);
  }
  const cell = value.toString(16);
  if (!h3IsValidCell(cell)) {
    throw new H3InputError(`Not a valid H3 cell integer: ${String(value)}`);
  }
  return cell;
}

/**
 * The ancestor of `cell` at a coarser (or equal) `resolution`. Children only
 * approximately tile their parent, so this is a grouping key for rollups,
 * not the cell a point inside `cell` falls in at that resolution.
 */
export function cellToParent(cell: H3Cell, resolution: number): H3Cell {
  assertCell(cell);
  assertResolution(resolution);
  if (resolution > h3GetResolution(cell)) {
    throw new H3InputError(
      `Parent resolution ${String(resolution)} is finer than the cell's ${String(h3GetResolution(cell))}`,
    );
  }
  return h3CellToParent(cell, resolution);
}

/** Every descendant of `cell` at a finer (or equal) `resolution`. */
export function cellToChildren(cell: H3Cell, resolution: number): H3Cell[] {
  assertCell(cell);
  assertResolution(resolution);
  if (resolution < h3GetResolution(cell)) {
    throw new H3InputError(
      `Child resolution ${String(resolution)} is coarser than the cell's ${String(h3GetResolution(cell))}`,
    );
  }
  return h3CellToChildren(cell, resolution);
}

/**
 * The cells whose centres lie inside a GeoJSON polygon (holes respected), at
 * `resolution`. This is the H3 covering a geofence is prefiltered with; a
 * small polygon can contain no cell centre at all, so callers that must not
 * miss a point should also add the cells of the polygon's vertices
 * ({@link polygonCovering} does both).
 */
export function polygonToCells(polygon: GeoJsonPolygon, resolution: number): H3Cell[] {
  assertResolution(resolution);
  assertPolygon(polygon);
  return h3PolygonToCells(
    polygon.coordinates.map((ring) => ring.map(([lon, lat]) => [lon, lat])),
    resolution,
    true,
  );
}

/**
 * A conservative H3 covering of a polygon for geofence prefiltering: the
 * cells whose centres are inside, plus every cell that holds a vertex, plus
 * one ring of neighbours around them, so a point near the edge is never
 * dropped by the prefilter. Confirm hits with an exact point-in-polygon test.
 */
export function polygonCovering(polygon: GeoJsonPolygon, resolution: number): H3Cell[] {
  const cells = new Set(polygonToCells(polygon, resolution));
  for (const ring of polygon.coordinates) {
    for (const [lon, lat] of ring) cells.add(latLngToCell(lat, lon, resolution));
  }
  const covering = new Set<H3Cell>();
  for (const cell of cells) for (const near of gridDisk(cell, 1)) covering.add(near);
  return [...covering];
}

function assertPolygon(polygon: GeoJsonPolygon): void {
  if (
    polygon?.type !== "Polygon" ||
    !Array.isArray(polygon.coordinates) ||
    polygon.coordinates.length === 0 ||
    polygon.coordinates.some(
      (ring) =>
        !Array.isArray(ring) ||
        ring.length < 4 ||
        ring.some(
          (p) =>
            !Array.isArray(p) ||
            !Number.isFinite(p[0]) ||
            !Number.isFinite(p[1]) ||
            Math.abs(p[0]) > 180 ||
            Math.abs(p[1]) > 90,
        ),
    )
  ) {
    throw new H3InputError("Not a GeoJSON Polygon with closed rings of [lon, lat] positions");
  }
}

/** The cell of a point as the BIGINT a database column stores (one call for the common case). */
export function latLngToCellBigInt(
  lat: number,
  lon: number,
  resolution: number = DEFAULT_RESOLUTION,
): bigint {
  return cellToBigInt(latLngToCell(lat, lon, resolution));
}
