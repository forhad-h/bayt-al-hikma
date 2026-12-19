/**
 * OpenSky's credit budget, from Ibn Majid's adapter. `/states/all` is priced
 * by the area of the box asked for (OpenSky REST docs, "API credit usage"):
 * up to 25 square degrees costs 1 credit, up to 100 costs 2, up to 400
 * costs 3, anything larger (or no box) costs 4.
 */
import type { OpenSkyBox } from "../geo/index.js";

/** Credits an anonymous caller gets per day. */
export const ANONYMOUS_DAILY_CREDITS = 400;

/** Anonymous state vectors only change every 10 seconds; polling faster is waste. */
export const MIN_ANONYMOUS_RESOLUTION_MS = 10_000;

/** Area of an OpenSky box in square degrees. */
export function openSkyBoxAreaSqDeg(box: OpenSkyBox): number {
  return Math.abs(box.lamax - box.lamin) * Math.abs(box.lomax - box.lomin);
}

/** Credits one `/states/all` request over `box` costs; 4 for the whole world (`null`). */
export function creditsPerRequest(box: OpenSkyBox | null): number {
  if (!box) return 4;
  const area = openSkyBoxAreaSqDeg(box);
  if (area <= 25) return 1;
  if (area <= 100) return 2;
  if (area <= 400) return 3;
  return 4;
}

/**
 * The shortest poll interval that spends at most `dailyCredits` in 24 hours,
 * and never polls faster than `minIntervalMs` (default: the 10 s anonymous
 * resolution). Throws when the budget does not cover one request a day.
 */
export function minPollIntervalMs(
  costPerRequest: number,
  dailyCredits: number = ANONYMOUS_DAILY_CREDITS,
  minIntervalMs: number = MIN_ANONYMOUS_RESOLUTION_MS,
): number {
  if (!(dailyCredits > 0)) throw new RangeError("dailyCredits must be positive");
  if (!(costPerRequest > 0)) throw new RangeError("costPerRequest must be positive");
  const requestsPerDay = Math.floor(dailyCredits / costPerRequest);
  if (requestsPerDay < 1) throw new RangeError("daily credits do not cover one request");
  return Math.max(minIntervalMs, Math.ceil(86_400_000 / requestsPerDay));
}

/** The requested interval, raised to the budget's floor for this box. */
export function effectivePollIntervalMs(
  requestedMs: number | null,
  box: OpenSkyBox | null,
  dailyCredits: number = ANONYMOUS_DAILY_CREDITS,
): number {
  const floor = minPollIntervalMs(creditsPerRequest(box), dailyCredits);
  return Math.max(requestedMs ?? floor, floor);
}
