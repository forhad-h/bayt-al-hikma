import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  canRead,
  CLASSIFICATION_ALIASES,
  CLASSIFICATION_CODES,
  CLASSIFICATION_LEVELS,
  classificationBanner,
  classificationLevel,
  compareClassification,
  highestClassification,
  isKnownClassification,
  normalizeClassification,
  portionMark,
  UNKNOWN_CLASSIFICATION_COLOR,
} from "./index.js";

describe("normalizeClassification", () => {
  it.each([
    [null, "UNCLASSIFIED"],
    ["", "UNCLASSIFIED"],
    ["unclass", "UNCLASSIFIED"],
    ["U", "UNCLASSIFIED"],
    ["fouo", "CUI"],
    ["Top Secret", "TOP_SECRET"],
    ["top-secret", "TOP_SECRET"],
    ["TOP_SECRET", "TOP_SECRET"],
    ["  secret ", "SECRET"],
    ["NATO restricted", "NATO RESTRICTED"],
  ])("%j → %s", (label, code) => {
    expect(normalizeClassification(label)).toBe(code);
  });
});

describe("ranking", () => {
  it("orders the known levels and puts unknown labels above them", () => {
    expect(CLASSIFICATION_LEVELS.map((l) => l.code)).toEqual([...CLASSIFICATION_CODES]);
    expect(compareClassification("SECRET", "CONFIDENTIAL")).toBeGreaterThan(0);
    expect(compareClassification("fouo", "CUI")).toBe(0);
    expect(classificationLevel("EYES ONLY")).toMatchObject({
      known: false,
      rank: 5,
      banner: "EYES ONLY",
      color: UNKNOWN_CLASSIFICATION_COLOR,
    });
    expect(isKnownClassification("ts")).toBe(true);
    expect(isKnownClassification("EYES ONLY")).toBe(false);
  });

  it("aggregates to the highest label", () => {
    expect(highestClassification([])).toBe("UNCLASSIFIED");
    expect(highestClassification(["U", "secret", "C"])).toBe("SECRET");
    expect(highestClassification(["TS", "EYES ONLY"])).toBe("EYES ONLY");
  });
});

describe("canRead (no read up)", () => {
  it.each([
    ["SECRET", "CONFIDENTIAL", true],
    ["SECRET", "SECRET", true],
    ["CONFIDENTIAL", "SECRET", false],
    [null, "UNCLASSIFIED", true],
    [null, "CUI", false],
    ["TOP_SECRET", "EYES ONLY", false],
    ["EYES ONLY", "EYES ONLY", true],
    ["EYES ONLY", "CUI", false],
    ["EYES ONLY", "U", true],
  ])("%s reading %s → %s", (clearance, label, expected) => {
    expect(canRead(clearance, label)).toBe(expected);
  });
});

describe("marks", () => {
  it("gives banners and portion marks", () => {
    expect(classificationBanner("ts")).toBe("TOP SECRET");
    expect(portionMark("secret")).toBe("(S)");
    expect(portionMark(undefined)).toBe("(U)");
  });
});

describe("spec/classification-levels.json", () => {
  it("is the same data as this module", () => {
    const spec = JSON.parse(
      readFileSync(new URL("../../spec/classification-levels.json", import.meta.url), "utf8"),
    ) as {
      levels: Array<Record<string, unknown>>;
      aliases: Record<string, string>;
      unknown: { color: string };
    };
    expect(spec.levels).toEqual(CLASSIFICATION_LEVELS.map(({ known: _known, ...rest }) => rest));
    expect(spec.aliases).toEqual(CLASSIFICATION_ALIASES);
    expect(spec.unknown.color).toBe(UNKNOWN_CLASSIFICATION_COLOR);
  });
});
