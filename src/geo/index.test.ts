import { describe, expect, it } from "vitest";

import {
  normalizePolygon,
  polygonCrossesAntimeridian,
  unwrapPolygon,
  bboxAreaSqDeg,
  bboxCenter,
  bboxContains,
  bearingDeg,
  deadReckon,
  destinationPoint,
  enclosingCircle,
  fromOpenSkyBox,
  GeoInputError,
  haversineM,
  interpolate,
  normalizeLon,
  parseBBox,
  pointInPolygon,
  safeParseBBox,
  splitAntimeridian,
  toOpenSkyBox,
  type GeoJsonPolygon,
} from "./index.js";

const JFK = { lat: 40.6413, lon: -73.7781 };
const LHR = { lat: 51.47, lon: -0.4543 };

describe("bbox parsing", () => {
  it("reads GeoJSON order by default and OpenSky order on request", () => {
    expect(parseBBox("-74.3,40.4,-73.6,41")).toEqual({
      minLon: -74.3,
      minLat: 40.4,
      maxLon: -73.6,
      maxLat: 41,
    });
    expect(parseBBox("40.4,-74.3,41.0,-73.6", { order: "latlon" })).toEqual({
      minLon: -74.3,
      minLat: 40.4,
      maxLon: -73.6,
      maxLat: 41,
    });
  });

  it("accepts a box across the antimeridian unless told not to", () => {
    expect(safeParseBBox("170,-10,-170,10").ok).toBe(true);
    expect(safeParseBBox("170,-10,-170,10", { allowAntimeridian: false })).toEqual({
      ok: false,
      error: "bbox minLon must be below maxLon",
    });
  });

  it.each(["", "1,2,3", "a,b,c,d", "0,0,200,1", "0,95,1,96", "0,10,1,5", "5,0,5,1", "1,2,3,4,5"])(
    "rejects %j",
    (text) => {
      expect(safeParseBBox(text).ok).toBe(false);
      expect(() => parseBBox(text)).toThrow(GeoInputError);
    },
  );
});

describe("bbox geometry", () => {
  const pacific = { minLon: 170, minLat: -10, maxLon: -170, maxLat: 10 };

  it("splits, contains, measures and centres a box across 180°", () => {
    expect(splitAntimeridian(pacific)).toEqual([
      { minLon: 170, minLat: -10, maxLon: 180, maxLat: 10 },
      { minLon: -180, minLat: -10, maxLon: -170, maxLat: 10 },
    ]);
    expect(bboxContains(pacific, { lat: 0, lon: 179 })).toBe(true);
    expect(bboxContains(pacific, { lat: 0, lon: -175 })).toBe(true);
    expect(bboxContains(pacific, { lat: 0, lon: 0 })).toBe(false);
    expect(bboxAreaSqDeg(pacific)).toBe(400);
    expect(bboxCenter(pacific)).toEqual({ lat: 0, lon: 180 });
  });

  it("converts to and from OpenSky's parameters, refusing a box across 180°", () => {
    const nyc = { minLon: -74.3, minLat: 40.4, maxLon: -73.6, maxLat: 41 };
    expect(toOpenSkyBox(nyc)).toEqual({ lamin: 40.4, lomin: -74.3, lamax: 41, lomax: -73.6 });
    expect(fromOpenSkyBox(toOpenSkyBox(nyc))).toEqual(nyc);
    expect(() => toOpenSkyBox(pacific)).toThrow(GeoInputError);
  });

  it("finds a circle that holds every corner", () => {
    const box = { minLon: 5, minLat: 45, maxLon: 11, maxLat: 48 };
    const circle = enclosingCircle(box);
    for (const lat of [45, 48])
      for (const lon of [5, 11]) {
        expect(haversineM(circle, { lat, lon })).toBeLessThanOrEqual(circle.radiusM);
      }
  });
});

describe("great-circle helpers", () => {
  it("measures JFK to Heathrow at about 5,540 km", () => {
    expect(haversineM(JFK, LHR) / 1000).toBeCloseTo(5540, -1);
  });

  it("round-trips destinationPoint with bearing and distance", () => {
    const d = haversineM(JFK, LHR);
    const end = destinationPoint(JFK, bearingDeg(JFK, LHR), d);
    expect(end.lat).toBeCloseTo(LHR.lat, 6);
    expect(end.lon).toBeCloseTo(LHR.lon, 6);
  });

  it("folds longitudes and crosses the antimeridian", () => {
    expect(normalizeLon(190)).toBe(-170);
    expect(normalizeLon(-190)).toBe(170);
    expect(normalizeLon(180)).toBe(180);
    const east = destinationPoint({ lat: 0, lon: 179.9 }, 90, 50_000);
    expect(east.lon).toBeLessThan(-179);
  });
});

describe("deadReckon and interpolate", () => {
  it("moves along the heading, stays put without speed, and caps stale fixes", () => {
    const fix = { lat: 47, lon: 8, speedMps: 100, headingDeg: 0 };
    expect(deadReckon(fix, 1000).lat).toBeCloseTo(47.899, 2);
    expect(deadReckon({ ...fix, speedMps: null }, 1000)).toEqual({ lat: 47, lon: 8 });
    expect(deadReckon({ ...fix, speedMps: 0 }, 1000)).toEqual({ lat: 47, lon: 8 });
    expect(deadReckon(fix, -5)).toEqual({ lat: 47, lon: 8 });
    expect(deadReckon(fix, 1000, 30)).toEqual(deadReckon(fix, 30));
  });

  it("interpolates along the great circle and clamps outside the window", () => {
    const a = { ...JFK, t: 0 };
    const b = { ...LHR, t: 100 };
    expect(interpolate(a, b, -1)).toEqual(JFK);
    expect(interpolate(a, b, 200)).toEqual(LHR);
    const mid = interpolate(a, b, 50);
    expect(haversineM(JFK, mid)).toBeCloseTo(haversineM(mid, LHR), -1);
  });
});

describe("pointInPolygon", () => {
  const square: GeoJsonPolygon = {
    type: "Polygon",
    coordinates: [
      [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
        [0, 0],
      ],
      [
        [4, 4],
        [6, 4],
        [6, 6],
        [4, 6],
        [4, 4],
      ],
    ],
  };

  it("respects the outer ring and holes", () => {
    expect(pointInPolygon({ lat: 2, lon: 2 }, square)).toBe(true);
    expect(pointInPolygon({ lat: 5, lon: 5 }, square)).toBe(false);
    expect(pointInPolygon({ lat: 20, lon: 2 }, square)).toBe(false);
  });
});

describe("polygons across the antimeridian", () => {
  const ring: [number, number][] = [
    [179, -1],
    [-179, -1],
    [-179, 1],
    [179, 1],
    [179, -1],
  ];
  const pacific = { type: "Polygon" as const, coordinates: [ring] };
  it("tells a crossing polygon from a wide one", () => {
    expect(polygonCrossesAntimeridian(pacific)).toBe(true);
    expect(
      polygonCrossesAntimeridian({
        type: "Polygon",
        coordinates: [
          [
            [-170, 0],
            [170, 0],
            [170, 1],
            [-170, 1],
            [-170, 0],
          ],
        ],
      }),
    ).toBe(true);
    expect(
      polygonCrossesAntimeridian({
        type: "Polygon",
        coordinates: [
          [
            [-90, 0],
            [80, 0],
            [80, 1],
            [-90, 1],
            [-90, 0],
          ],
        ],
      }),
    ).toBe(false);
  });
  it("unwraps to 0..360 and normalizes back", () => {
    expect(unwrapPolygon(pacific).coordinates[0]![1]).toEqual([181, -1]);
    expect(
      normalizePolygon({
        type: "Polygon",
        coordinates: [
          [
            [179, -1],
            [181, -1],
            [181, 1],
            [179, 1],
            [179, -1],
          ],
        ],
      }),
    ).toEqual(pacific);
  });
  it("tests points on either side", () => {
    expect(pointInPolygon({ lat: 0, lon: -179.9 }, pacific)).toBe(true);
    expect(pointInPolygon({ lat: 0, lon: 179.9 }, pacific)).toBe(true);
    expect(pointInPolygon({ lat: 0, lon: 0 }, pacific)).toBe(false);
  });
});
