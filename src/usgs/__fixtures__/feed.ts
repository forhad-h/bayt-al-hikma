/** A trimmed summary feed in USGS's documented GeoJSON shape, with bad features on purpose. */
export const T0 = Date.parse("2026-12-22T10:00:00.000Z");

export const FEED = {
  type: "FeatureCollection",
  metadata: {
    generated: T0 + 600_000,
    url: "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_week.geojson",
    title: "USGS Magnitude 2.5+ Earthquakes, Past Week",
    status: 200,
    api: "1.14.1",
    count: 5,
  },
  features: [
    {
      type: "Feature",
      properties: {
        mag: 4.6,
        place: "12 km SSW of Somewhere, Alaska",
        time: T0,
        updated: T0 + 120_000,
        url: "https://earthquake.usgs.gov/earthquakes/eventpage/ak0001",
        status: "reviewed",
        tsunami: 0,
        sig: 326,
        net: "ak",
        code: "0001",
        magType: "ml",
        type: "earthquake",
        title: "M 4.6 - 12 km SSW of Somewhere, Alaska",
        alert: null,
      },
      geometry: { type: "Point", coordinates: [-150.1, 61.2, 35.4] },
      id: "ak0001",
    },
    {
      type: "Feature",
      properties: {
        mag: 6.1,
        place: "off the coast",
        time: T0 + 3_600_000,
        updated: T0 + 3_700_000,
        tsunami: 1,
        sig: 700,
        magType: "mww",
        alert: "yellow",
        status: "automatic",
      },
      geometry: { type: "Point", coordinates: [142.3, 38.1, 10] },
      id: "us7000b",
    },
    // An older revision of ak0001: the newer one above wins.
    {
      type: "Feature",
      properties: { mag: 4.4, time: T0, updated: T0 + 60_000 },
      geometry: { type: "Point", coordinates: [-150.1, 61.2, 30] },
      id: "ak0001",
    },
    { type: "Feature", properties: { mag: 3, time: T0 }, geometry: null, id: "nopos" },
    {
      type: "Feature",
      properties: { mag: 3 },
      geometry: { type: "Point", coordinates: [0, 0] },
      id: "notime",
    },
  ],
};
