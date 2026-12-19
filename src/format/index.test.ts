import { describe, expect, it } from "vitest";

import {
  altitudeColor,
  altitudeColorExpression,
  altitudeRgba,
  formatAge,
  formatAltitude,
  formatCoord,
  formatHeading,
  formatSpeed,
  formatVerticalRate,
  GROUND_COLOR,
  MISSING,
  trackLabel,
} from "./index.js";

describe("formatters", () => {
  it("formats values and placeholders", () => {
    expect(formatAltitude(1219.2)).toBe("4,000 ft");
    expect(formatAltitude(null)).toBe(MISSING);
    expect(formatAltitude(undefined, "n/a")).toBe("n/a");
    expect(formatSpeed(82.3)).toBe("160 kt");
    expect(formatSpeed(-1)).toBe(MISSING);
    expect(formatVerticalRate(6.2)).toBe("+1,220 ft/min");
    expect(formatVerticalRate(-5)).toBe("-984 ft/min");
    expect(formatHeading(41.5)).toBe("042°");
    expect(formatHeading(359.6)).toBe("000°");
    expect(formatHeading(-90)).toBe("270°");
    expect(formatCoord(40.6413, -73.7781)).toBe("40.6413° N, 73.7781° W");
    expect(formatAge(12)).toBe("12 s ago");
    expect(formatAge(301)).toBe("5 min ago");
    expect(formatAge(3 * 3600 + 5)).toBe("3 h ago");
    expect(trackLabel({ callsign: " DAL1234 ", id: "a4b2c1" })).toBe("DAL1234");
    expect(trackLabel({ callsign: "   ", id: "a4b2c1" })).toBe("a4b2c1");
  });
});

describe("altitude colours", () => {
  it("uses the stops, interpolates between them and greys out the ground", () => {
    expect(altitudeColor(0)).toBe("#ffd166");
    expect(altitudeColor(3000)).toBe("#06d6a0");
    expect(altitudeColor(20000)).toBe("#b388ff");
    expect(altitudeColor(6000)).toMatch(/^#[0-9a-f]{6}$/);
    expect(altitudeColor(6000)).not.toBe("#06d6a0");
    expect(altitudeColor(5000, true)).toBe(GROUND_COLOR);
    expect(altitudeColor(null)).toBe(GROUND_COLOR);
    expect(altitudeRgba(0)).toEqual([255, 209, 102, 255]);
  });

  it("builds a MapLibre expression with the same stops", () => {
    const expr = altitudeColorExpression();
    expect(expr[0]).toBe("case");
    expect(expr[2]).toBe(GROUND_COLOR);
    expect(JSON.stringify(expr[3])).toContain('"#4cc9f0"');
  });
});
