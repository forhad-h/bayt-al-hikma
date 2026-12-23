import { describe, expect, it } from "vitest";

import type { GeoJsonPolygon } from "../geo/index.js";
import { getResolution, latLngToCell } from "./../h3/index.js";

import { GeofenceIndex, coveringFor, MAX_COVERING_CELLS } from "./index.js";

function box(minLon: number, minLat: number, maxLon: number, maxLat: number): GeoJsonPolygon {
  return {
    type: "Polygon",
    coordinates: [
      [
        [minLon, minLat],
        [maxLon, minLat],
        [maxLon, maxLat],
        [minLon, maxLat],
        [minLon, minLat],
      ],
    ],
  };
}

const JFK = box(-73.83, 40.62, -73.74, 40.67);
const MANHATTAN = box(-74.02, 40.7, -73.93, 40.88);
const indexed = (id: string, polygon: GeoJsonPolygon) => ({
  id,
  polygon,
  covering: coveringFor(polygon),
});

describe("coveringFor", () => {
  it("uses resolution 7 for a city-sized polygon, and holds every vertex's cell", () => {
    const covering = coveringFor(JFK);
    expect(covering.resolution).toBe(7);
    expect(covering.cells.length).toBeGreaterThan(0);
    for (const [lon, lat] of JFK.coordinates[0] ?? []) {
      expect(covering.cells).toContain(latLngToCell(lat, lon, 7));
    }
  });

  it("coarsens a continent-sized polygon to stay under the cell cap", () => {
    const covering = coveringFor(box(-125, 25, -66, 49));
    expect(covering.resolution).toBeLessThan(7);
    expect(covering.cells.length).toBeLessThanOrEqual(MAX_COVERING_CELLS);
    expect(getResolution(covering.cells[0] ?? "")).toBe(covering.resolution);
  });
});

describe("GeofenceIndex", () => {
  const index = new GeofenceIndex([indexed("jfk", JFK), indexed("manhattan", MANHATTAN)]);

  it("finds the geofence holding a point and none for a point outside all", () => {
    expect(index.containing({ lat: 40.6413, lon: -73.7781 })).toEqual(["jfk"]);
    expect(index.containing({ lat: 40.78, lon: -73.97 })).toEqual(["manhattan"]);
    expect(index.containing({ lat: 40.5, lon: -74.2 })).toEqual([]);
  });

  it("rejects a prefilter hit that is just outside the polygon (exact test)", () => {
    // Inside the covering's outer ring of cells, outside the box.
    expect(index.containing({ lat: 40.6195, lon: -73.79 })).toEqual([]);
  });

  it("respects holes", () => {
    const ring = {
      type: "Polygon" as const,
      coordinates: [
        JFK.coordinates[0] ?? [],
        (box(-73.8, 40.63, -73.77, 40.65).coordinates[0] ?? []).reverse(),
      ],
    };
    const holed = new GeofenceIndex([indexed("ring", ring)]);
    expect(holed.containing({ lat: 40.64, lon: -73.785 })).toEqual([]);
    expect(holed.containing({ lat: 40.665, lon: -73.82 })).toEqual(["ring"]);
  });

  it("groups points by geofence", () => {
    const occupancy = index.occupancy([
      { key: "a", lat: 40.6413, lon: -73.7781 },
      { key: "b", lat: 40.78, lon: -73.97 },
      { key: "c", lat: 40.65, lon: -73.8 },
    ]);
    expect(Object.fromEntries(occupancy)).toEqual({ jfk: ["a", "c"], manhattan: ["b"] });
  });

  it("evaluates 1,000 entities against 100 geofences in under 100 ms", () => {
    const geofences = Array.from({ length: 100 }, (_, i) => {
      const lon = -74.3 + (i % 10) * 0.07;
      const lat = 40.4 + Math.floor(i / 10) * 0.06;
      return indexed(`g${i}`, box(lon, lat, lon + 0.05, lat + 0.04));
    });
    const big = new GeofenceIndex(geofences);
    let seed = 42;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const points = Array.from({ length: 1000 }, (_, i) => ({
      key: i,
      lat: 40.4 + rand() * 0.6,
      lon: -74.3 + rand() * 0.7,
    }));
    big.occupancy(points); // warm up
    const started = performance.now();
    const result = big.occupancy(points);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(100);
    // Same answer as testing every pair exactly.
    let hits = 0;
    for (const ids of result.values()) hits += ids.length;
    let expected = 0;
    for (const p of points) {
      for (const g of geofences) {
        const corners = g.polygon.coordinates[0] as [number, number][];
        const [minLon, minLat] = corners[0] as [number, number];
        const [maxLon, maxLat] = corners[2] as [number, number];
        if (p.lon >= minLon && p.lon <= maxLon && p.lat >= minLat && p.lat <= maxLat) expected += 1;
      }
    }
    expect(hits).toBe(expected);
  });
});
