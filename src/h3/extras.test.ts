import { describe, expect, it } from "vitest";

import { pointInPolygon, type GeoJsonPolygon } from "../geo/index.js";
import {
  bigIntToCell,
  cellToChildren,
  cellToParent,
  getResolution,
  H3InputError,
  latLngToCell,
  latLngToCellBigInt,
  polygonCovering,
  polygonToCells,
} from "./index.js";

const NYC = { lat: 40.7128, lon: -74.006 };

describe("parents and children", () => {
  it("relates Ibn Majid's resolution-8 cells to al-Idrisi's resolution 7", () => {
    const res8 = latLngToCell(NYC.lat, NYC.lon, 8);
    const parent = cellToParent(res8, 7);
    expect(getResolution(parent)).toBe(7);
    expect(cellToChildren(parent, 8)).toContain(res8);
    expect(cellToChildren(parent, 8)).toHaveLength(7);
  });

  it("does not promise a point's parent cell is its own coarser cell", () => {
    // H3 children only approximately tile their parent: near an edge, the parent of a
    // point's res-8 cell can differ from the point's res-7 cell. Recompute from lat/lon
    // when an exact cell at another resolution matters.
    const res8 = latLngToCell(NYC.lat, NYC.lon, 8);
    expect(cellToParent(res8, 7)).not.toBe(latLngToCell(NYC.lat, NYC.lon, 7));
  });

  it("rejects the wrong direction", () => {
    const res7 = latLngToCell(NYC.lat, NYC.lon, 7);
    expect(() => cellToParent(res7, 8)).toThrow(H3InputError);
    expect(() => cellToChildren(res7, 6)).toThrow(H3InputError);
  });
});

describe("polygon coverings", () => {
  // Central Park, roughly.
  const park: GeoJsonPolygon = {
    type: "Polygon",
    coordinates: [
      [
        [-73.9819, 40.7681],
        [-73.958, 40.8006],
        [-73.9493, 40.7968],
        [-73.973, 40.7644],
        [-73.9819, 40.7681],
      ],
    ],
  };

  it("lists the cells whose centres are inside", () => {
    const cells = polygonToCells(park, 9);
    expect(cells.length).toBeGreaterThan(5);
    expect(cells.every((c) => getResolution(c) === 9)).toBe(true);
  });

  it("gives a covering no point inside the polygon escapes", () => {
    const covering = new Set(polygonCovering(park, 8));
    for (let i = 0; i <= 40; i++) {
      for (let j = 0; j <= 40; j++) {
        const lon = -73.9819 + (0.0326 * i) / 40;
        const lat = 40.7644 + (0.0362 * j) / 40;
        if (pointInPolygon({ lat, lon }, park)) {
          expect(covering.has(latLngToCell(lat, lon, 8))).toBe(true);
        }
      }
    }
  });

  it("rejects something that is not a polygon", () => {
    expect(() => polygonToCells({ type: "Polygon", coordinates: [[[0, 0]]] }, 7)).toThrow(
      H3InputError,
    );
  });
});

describe("latLngToCellBigInt", () => {
  it("matches the BIGINT Ibn Majid stores (h3_lat_lng_to_cell::bigint)", () => {
    const value = latLngToCellBigInt(NYC.lat, NYC.lon, 8);
    expect(value).toBe(BigInt(`0x${latLngToCell(NYC.lat, NYC.lon, 8)}`));
    expect(bigIntToCell(value)).toBe(latLngToCell(NYC.lat, NYC.lon, 8));
    expect(value < 2n ** 63n).toBe(true);
  });
});
