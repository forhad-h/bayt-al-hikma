import { describe, expect, it } from "vitest";

import { KNOWN_CELLS, PENTAGON_RES_7 } from "./__fixtures__/known-cells.js";
import {
  DEFAULT_RESOLUTION,
  type GeoJsonPosition,
  H3InputError,
  bigIntToCell,
  cellToBigInt,
  cellToBoundary,
  cellToLatLng,
  compactCells,
  getResolution,
  isValidCell,
  kRing,
  latLngToCell,
  uncompactCells,
} from "./index.js";

const NYC = KNOWN_CELLS.find((k) => k.name === "New York")!;
const NYC_RES_7 = NYC.cells[7]!;

/** Great-circle distance in metres. */
function haversineMetres(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_008.8 * Math.asin(Math.sqrt(h));
}

/** Ray-casting point-in-ring test in lon/lat space (fine away from the antimeridian). */
function ringContains(ring: GeoJsonPosition[], lon: number, lat: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Twice the signed area of a ring (shoelace); positive means counter-clockwise. */
function signedArea2(ring: GeoJsonPosition[]): number {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [x1, y1] = ring[i]!;
    const [x2, y2] = ring[i + 1]!;
    sum += x1 * y2 - x2 * y1;
  }
  return sum;
}

describe("latLngToCell", () => {
  describe.each(KNOWN_CELLS)("$name ($lat, $lon)", ({ lat, lon, cells }) => {
    it.each(Object.entries(cells))("resolution %s → %s", (resolution, expected) => {
      expect(latLngToCell(lat, lon, Number(resolution))).toBe(expected);
    });
  });

  it("defaults to resolution 7", () => {
    expect(DEFAULT_RESOLUTION).toBe(7);
    expect(latLngToCell(NYC.lat, NYC.lon)).toBe(NYC_RES_7);
    expect(getResolution(latLngToCell(NYC.lat, NYC.lon))).toBe(7);
  });

  it("accepts the coordinate extremes", () => {
    for (const [lat, lon] of [
      [90, 0],
      [-90, 0],
      [0, 180],
      [0, -180],
    ] as const) {
      expect(isValidCell(latLngToCell(lat, lon))).toBe(true);
    }
  });

  it.each([
    [91, 0, 7],
    [-90.0001, 0, 7],
    [0, 180.5, 7],
    [0, -181, 7],
    [Number.NaN, 0, 7],
    [0, Number.POSITIVE_INFINITY, 7],
    [0, 0, -1],
    [0, 0, 16],
    [0, 0, 7.5],
  ])("rejects lat=%s lon=%s resolution=%s", (lat, lon, resolution) => {
    expect(() => latLngToCell(lat, lon, resolution)).toThrow(H3InputError);
  });
});

describe("cellToLatLng", () => {
  it.each(KNOWN_CELLS.filter((k) => k.cells[7] !== undefined))(
    "round-trips $name: the cell's center maps back to the same cell",
    ({ lat, lon, cells }) => {
      const cell = cells[7]!;
      const center = cellToLatLng(cell);
      expect(latLngToCell(center.lat, center.lon, 7)).toBe(cell);
      // A res-7 hexagon's circumradius is about its edge length (~1.4 km).
      expect(haversineMetres({ lat, lon }, center)).toBeLessThan(2_000);
    },
  );

  it("returns lat/lon in range for every fixture resolution", () => {
    for (const { cells } of KNOWN_CELLS) {
      for (const cell of Object.values(cells)) {
        const { lat, lon } = cellToLatLng(cell);
        expect(lat).toBeGreaterThanOrEqual(-90);
        expect(lat).toBeLessThanOrEqual(90);
        expect(lon).toBeGreaterThanOrEqual(-180);
        expect(lon).toBeLessThanOrEqual(180);
      }
    }
  });

  it("rejects an invalid cell", () => {
    expect(() => cellToLatLng("not-a-cell")).toThrow(H3InputError);
    expect(() => cellToLatLng("")).toThrow(H3InputError);
  });
});

describe("cellToBoundary", () => {
  it("returns a closed GeoJSON polygon for a hexagon", () => {
    const polygon = cellToBoundary(NYC_RES_7);
    expect(polygon.type).toBe("Polygon");
    expect(polygon.coordinates).toHaveLength(1);
    const ring = polygon.coordinates[0]!;
    expect(ring).toHaveLength(7); // 6 vertices + the closing repeat
    expect(ring.at(-1)).toEqual(ring[0]);
  });

  it("puts longitude first and winds counter-clockwise (RFC 7946)", () => {
    const ring = cellToBoundary(NYC_RES_7).coordinates[0]!;
    for (const [lon, lat] of ring) {
      expect(lon).toBeCloseTo(NYC.lon, 1);
      expect(lat).toBeCloseTo(NYC.lat, 1);
    }
    expect(signedArea2(ring)).toBeGreaterThan(0);
  });

  it("contains the point that was indexed", () => {
    for (const { name, lat, lon, cells } of KNOWN_CELLS) {
      if (name === "Antimeridian") continue; // lon/lat ray casting breaks across ±180
      const ring = cellToBoundary(cells[7] ?? latLngToCell(lat, lon, 7)).coordinates[0]!;
      expect(ringContains(ring, lon, lat), name).toBe(true);
    }
  });

  it("closes a pentagon's ring too", () => {
    const ring = cellToBoundary(PENTAGON_RES_7).coordinates[0]!;
    expect(ring.length).toBeGreaterThanOrEqual(6);
    expect(ring.at(-1)).toEqual(ring[0]);
  });

  it("rejects an invalid cell", () => {
    expect(() => cellToBoundary("ffffffffffffffff")).toThrow(H3InputError);
  });
});

describe("kRing", () => {
  it.each([0, 1, 2, 3, 5, 10])("has 3k² + 3k + 1 cells for k = %i", (k) => {
    const disk = kRing(NYC_RES_7, k);
    expect(disk).toHaveLength(3 * k * k + 3 * k + 1);
    expect(new Set(disk).size).toBe(disk.length);
  });

  it("includes the origin and stays at the origin's resolution", () => {
    const disk = kRing(NYC_RES_7, 2);
    expect(disk).toContain(NYC_RES_7);
    expect(disk.every((cell) => getResolution(cell) === 7)).toBe(true);
  });

  it("is just the origin for k = 0", () => {
    expect(kRing(NYC_RES_7, 0)).toEqual([NYC_RES_7]);
  });

  it("has one cell fewer per ring around a pentagon", () => {
    expect(kRing(PENTAGON_RES_7, 1)).toHaveLength(6);
  });

  it.each([-1, 1.5, Number.NaN])("rejects k = %s", (k) => {
    expect(() => kRing(NYC_RES_7, k)).toThrow(H3InputError);
  });
});

describe("compactCells / uncompactCells", () => {
  const children = uncompactCells([NYC.cells[0]!], 3); // every res-3 child of a res-0 cell

  it("compacts a complete set of children to their parent", () => {
    expect(compactCells(children)).toEqual([NYC.cells[0]]);
  });

  it("uncompact(compact(x)) returns x for a ring of cells", () => {
    const disk = kRing(NYC_RES_7, 6);
    const compacted = compactCells(disk);
    expect(compacted.length).toBeLessThan(disk.length);
    expect(new Set(uncompactCells(compacted, 7))).toEqual(new Set(disk));
  });

  it("compact(uncompact(x)) returns x for an already compact set", () => {
    const compacted = compactCells(kRing(NYC_RES_7, 6));
    expect(new Set(compactCells(uncompactCells(compacted, 7)))).toEqual(new Set(compacted));
  });

  it("ignores duplicates when compacting", () => {
    expect(compactCells([...children, ...children])).toEqual([NYC.cells[0]]);
  });

  it("handles empty input", () => {
    expect(compactCells([])).toEqual([]);
    expect(uncompactCells([], 7)).toEqual([]);
  });

  it("rejects mixed resolutions when compacting", () => {
    expect(() => compactCells([NYC.cells[7]!, NYC.cells[9]!])).toThrow(H3InputError);
  });

  it("rejects a target resolution finer cells cannot reach", () => {
    expect(() => uncompactCells([NYC.cells[9]!], 7)).toThrow(H3InputError);
    expect(() => uncompactCells([NYC_RES_7], 16)).toThrow(H3InputError);
  });

  it("rejects invalid cells", () => {
    expect(() => compactCells(["nope"])).toThrow(H3InputError);
    expect(() => uncompactCells(["nope"], 7)).toThrow(H3InputError);
  });
});

describe("cellToBigInt / bigIntToCell", () => {
  it("round-trips every fixture cell", () => {
    for (const { cells } of KNOWN_CELLS) {
      for (const cell of Object.values(cells)) {
        expect(bigIntToCell(cellToBigInt(cell))).toBe(cell);
      }
    }
  });

  it("fits a signed 64-bit BIGINT column", () => {
    const max = 2n ** 63n - 1n;
    for (const { cells } of KNOWN_CELLS) {
      for (const cell of Object.values(cells)) {
        const value = cellToBigInt(cell);
        expect(value).toBeGreaterThan(0n);
        expect(value).toBeLessThanOrEqual(max);
      }
    }
  });

  it("matches the documented integer for the H3 docs example", () => {
    expect(cellToBigInt("87283472bffffff")).toBe(0x87283472bffffffn);
  });

  it("rejects values that are not cells", () => {
    expect(() => bigIntToCell(-1n)).toThrow(H3InputError);
    expect(() => bigIntToCell(0n)).toThrow(H3InputError);
    expect(() => cellToBigInt("xyz")).toThrow(H3InputError);
  });
});

describe("isValidCell", () => {
  it("never throws", () => {
    expect(isValidCell(NYC_RES_7)).toBe(true);
    expect(isValidCell("")).toBe(false);
    expect(isValidCell(42)).toBe(false);
    expect(isValidCell(undefined)).toBe(false);
  });
});
