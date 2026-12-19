/**
 * Security classification labels, one vocabulary for every platform.
 *
 * Ported from Ibn Sina's briefing classification (the most complete of the
 * three that existed), with Nizam al-Mulk's codes as the canonical spelling
 * and al-Idrisi's `FOUO` kept as an alias of CUI. The language-neutral source
 * is `spec/classification-levels.json`; a test keeps this module equal to it.
 *
 * Rules: labels are matched case-insensitively, with spaces, hyphens and
 * underscores treated alike. A missing label is UNCLASSIFIED. A label that is
 * not recognised ranks above every known level, so an unfamiliar caveat errs
 * on the side of protection, and is shown as given.
 */

export const CLASSIFICATION_CODES = [
  "UNCLASSIFIED",
  "CUI",
  "CONFIDENTIAL",
  "SECRET",
  "TOP_SECRET",
] as const;
export type ClassificationCode = (typeof CLASSIFICATION_CODES)[number];

export interface ClassificationLevel {
  /** Canonical code, or the normalised label itself when it is not recognised. */
  readonly code: string;
  readonly known: boolean;
  /** 0 (UNCLASSIFIED) to 4 (TOP_SECRET); 5 for any unknown label. */
  readonly rank: number;
  /** Text for page and screen banners. */
  readonly banner: string;
  /** Portion mark without parentheses, e.g. `S`. */
  readonly portion: string;
  /** Banner colour. */
  readonly color: string;
}

export const CLASSIFICATION_LEVELS: readonly ClassificationLevel[] = [
  {
    code: "UNCLASSIFIED",
    known: true,
    rank: 0,
    banner: "UNCLASSIFIED",
    portion: "U",
    color: "#007a33",
  },
  { code: "CUI", known: true, rank: 1, banner: "CUI", portion: "CUI", color: "#502b85" },
  {
    code: "CONFIDENTIAL",
    known: true,
    rank: 2,
    banner: "CONFIDENTIAL",
    portion: "C",
    color: "#0033a0",
  },
  { code: "SECRET", known: true, rank: 3, banner: "SECRET", portion: "S", color: "#c8102e" },
  {
    code: "TOP_SECRET",
    known: true,
    rank: 4,
    banner: "TOP SECRET",
    portion: "TS",
    color: "#ff8c00",
  },
];

export const CLASSIFICATION_ALIASES: Readonly<Record<string, ClassificationCode>> = {
  U: "UNCLASSIFIED",
  UNCLASS: "UNCLASSIFIED",
  UNCLAS: "UNCLASSIFIED",
  OFFICIAL: "UNCLASSIFIED",
  FOUO: "CUI",
  C: "CONFIDENTIAL",
  S: "SECRET",
  TS: "TOP_SECRET",
  "TOP SECRET": "TOP_SECRET",
  TOPSECRET: "TOP_SECRET",
};

export const UNKNOWN_CLASSIFICATION_COLOR = "#5b2c06";

const BY_CODE = new Map(CLASSIFICATION_LEVELS.map((level) => [level.code, level]));
const BY_SPACED_CODE = new Map(
  CLASSIFICATION_LEVELS.map((level) => [level.code.replace(/_/g, " "), level.code]),
);

/** The canonical code for a label, or the label upper-cased with single spaces when unknown. */
export function normalizeClassification(label: string | null | undefined): string {
  const key = String(label ?? "")
    .toUpperCase()
    .replace(/[-_]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ");
  if (key === "") return "UNCLASSIFIED";
  return CLASSIFICATION_ALIASES[key] ?? BY_SPACED_CODE.get(key) ?? key;
}

/** True when the label is one of the known levels or their aliases. */
export function isKnownClassification(label: string | null | undefined): boolean {
  return BY_CODE.has(normalizeClassification(label));
}

/** The level for a label; unknown labels outrank every known level. */
export function classificationLevel(label: string | null | undefined): ClassificationLevel {
  const code = normalizeClassification(label);
  return (
    BY_CODE.get(code) ?? {
      code,
      known: false,
      rank: CLASSIFICATION_LEVELS.length,
      banner: code,
      portion: code,
      color: UNKNOWN_CLASSIFICATION_COLOR,
    }
  );
}

/** Negative when `a` is lower than `b`, 0 when equal, positive when higher. */
export function compareClassification(
  a: string | null | undefined,
  b: string | null | undefined,
): number {
  return classificationLevel(a).rank - classificationLevel(b).rank;
}

/**
 * The most restrictive label among `labels` (UNCLASSIFIED for none): the
 * aggregate classification of anything built from them.
 */
export function highestClassification(labels: Iterable<string | null | undefined>): string {
  let best = classificationLevel(null);
  for (const label of labels) {
    const level = classificationLevel(label);
    if (level.rank > best.rank) best = level;
  }
  return best.code;
}

/**
 * Bell-LaPadula "no read up": may someone cleared to `clearance` see data
 * labelled `label`? An unknown label is readable only with exactly that
 * clearance; an unknown clearance reads nothing above UNCLASSIFIED.
 */
export function canRead(
  clearance: string | null | undefined,
  label: string | null | undefined,
): boolean {
  const c = classificationLevel(clearance);
  const l = classificationLevel(label);
  if (!l.known) return c.code === l.code;
  if (!c.known) return l.rank === 0;
  return c.rank >= l.rank;
}

/** Banner text, e.g. `TOP SECRET`. */
export function classificationBanner(label: string | null | undefined): string {
  return classificationLevel(label).banner;
}

/** Portion mark with parentheses, e.g. `(S)`. */
export function portionMark(label: string | null | undefined): string {
  return `(${classificationLevel(label).portion})`;
}
