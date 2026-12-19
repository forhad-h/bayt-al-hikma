/**
 * Replays a saved `/states/all` response as if it were live, from Ibn
 * Majid's fixture source: every call moves each airborne aircraft forward
 * along its track at its speed (dead reckoning) and stamps it with the
 * current time. Lets a pipeline, a demo or a browser test run with no access
 * to OpenSky. Pure: the caller loads the saved response however it likes.
 */
import { deadReckon } from "../geo/index.js";
import type { StatesResponse } from "./state-vector.js";

/** A copy of a raw state array, `seconds` later, stamped `nowSec`. */
export function advanceStateArray(
  raw: readonly unknown[],
  seconds: number,
  nowSec: number,
): unknown[] {
  const out = [...raw];
  const lon = raw[5];
  const lat = raw[6];
  const onGround = raw[8];
  const velocity = raw[9];
  const track = raw[10];
  if (
    typeof lat === "number" &&
    typeof lon === "number" &&
    typeof velocity === "number" &&
    typeof track === "number" &&
    onGround !== true
  ) {
    const next = deadReckon({ lat, lon, speedMps: velocity, headingDeg: track }, seconds);
    out[6] = Math.max(-89.9, Math.min(89.9, next.lat));
    out[5] = next.lon;
  }
  if (raw[3] !== null && raw[3] !== undefined) out[3] = nowSec;
  out[4] = nowSec;
  return out;
}

export class ReplaySource {
  private startedAt: number | null = null;

  constructor(
    private readonly saved: StatesResponse,
    private readonly now: () => number = Date.now,
  ) {}

  /** The saved response, moved on by the time since the first call. */
  fetchStates(): StatesResponse {
    const nowMs = this.now();
    this.startedAt ??= nowMs;
    const seconds = (nowMs - this.startedAt) / 1000;
    const nowSec = Math.floor(nowMs / 1000);
    return {
      time: nowSec,
      states: (this.saved.states ?? []).map((raw) => advanceStateArray(raw, seconds, nowSec)),
    };
  }
}
