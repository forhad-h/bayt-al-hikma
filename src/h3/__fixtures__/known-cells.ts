/**
 * Golden fixtures: points with their H3 cells at several resolutions.
 *
 * The first entry is the worked example from the H3 documentation
 * (h3geo.org, `latLngToCell(37.3615593, -122.0553238, 7)`), so the suite is
 * anchored to an external source and not only to h3-js's own output. The rest
 * were recorded from h3-js 4.5.0 and pin its behaviour: a library upgrade
 * that moves any of them fails the tests instead of silently re-bucketing
 * stored tracks. They cover both hemispheres, the equator and prime meridian,
 * the antimeridian and a near-polar point.
 */
export interface KnownCell {
  readonly name: string;
  readonly lat: number;
  readonly lon: number;
  readonly cells: Readonly<Record<number, string>>;
}

export const KNOWN_CELLS: readonly KnownCell[] = [
  { name: "H3 docs example", lat: 37.3615593, lon: -122.0553238, cells: { 7: "87283472bffffff" } },
  {
    name: "New York",
    lat: 40.7128,
    lon: -74.006,
    cells: {
      0: "802bfffffffffff",
      7: "872a1072cffffff",
      9: "892a1072893ffff",
      15: "8f2a10728906185",
    },
  },
  {
    name: "London",
    lat: 51.5074,
    lon: -0.1278,
    cells: {
      0: "8019fffffffffff",
      7: "87195da49ffffff",
      9: "89195da49b7ffff",
      15: "8f195da49a2d8ca",
    },
  },
  {
    name: "Dhaka",
    lat: 23.8103,
    lon: 90.4125,
    cells: {
      0: "803dfffffffffff",
      7: "873cf13b0ffffff",
      9: "893cf13b04fffff",
      15: "8f3cf13b041b476",
    },
  },
  {
    name: "Sydney",
    lat: -33.8688,
    lon: 151.2093,
    cells: {
      0: "80bffffffffffff",
      7: "87be0e35cffffff",
      9: "89be0e35cbbffff",
      15: "8fbe0e35cbad0a8",
    },
  },
  {
    name: "Near the North Pole",
    lat: 89.9,
    lon: 0,
    cells: {
      0: "8001fffffffffff",
      7: "870326352ffffff",
      9: "8903263522bffff",
      15: "8f0326352285762",
    },
  },
  {
    name: "Antimeridian",
    lat: 0,
    lon: 179.99,
    cells: {
      0: "807ffffffffffff",
      7: "877eb5722ffffff",
      9: "897eb5722a7ffff",
      15: "8f7eb5722a56823",
    },
  },
  {
    name: "Null Island",
    lat: 0,
    lon: 0,
    cells: {
      0: "8075fffffffffff",
      7: "87754e64dffffff",
      9: "89754e64993ffff",
      15: "8f754e64992d6d8",
    },
  },
];

/** A resolution-7 pentagon (one of the 12 per resolution). */
export const PENTAGON_RES_7 = "870800000ffffff";
