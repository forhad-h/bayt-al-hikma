/**
 * Offline sync for Automerge documents: Lamport clocks, change exchange by heads,
 * and a replay that checks merges converge whatever the order.
 *
 * `@automerge/automerge` is an optional peer dependency: install it in the app
 * that imports this entry point. Nothing else in the package needs it.
 *
 * Exchange, for an edge that was offline:
 * 1. The edge sends `changesSince(doc, lastSyncedHeads)` and its heads.
 * 2. The server `mergeChanges` them into its copy, then answers with
 *    `changesSince(serverDoc, edgeHeads)`: what the edge has not seen.
 * 3. The edge merges the answer and remembers the server's heads.
 * Automerge merges are commutative, so any order of the same changes gives the
 * same document; `replayOrders` shows it for a concrete set of changes.
 */
import * as A from "@automerge/automerge";

export type Heads = A.Heads;

/** A Lamport clock: ticks on each local event, jumps past any timestamp it sees. */
export class LamportClock {
  private t: number;

  constructor(start = 0) {
    if (!Number.isSafeInteger(start) || start < 0)
      throw new RangeError("start must be a non-negative integer");
    this.t = start;
  }

  get value(): number {
    return this.t;
  }

  /** A local event: returns its timestamp. */
  tick(): number {
    this.t += 1;
    return this.t;
  }

  /** A received timestamp: the clock moves past it; returns the receive event's timestamp. */
  observe(remote: number): number {
    if (!Number.isSafeInteger(remote) || remote < 0)
      throw new RangeError("remote must be a non-negative integer");
    this.t = Math.max(this.t, remote) + 1;
    return this.t;
  }
}

/** Changes in `doc` that a peer at `heads` lacks. Unknown or empty heads mean everything. */
export function changesSince<T>(
  doc: A.Doc<T>,
  heads: Heads | readonly string[] | null | undefined,
): Uint8Array[] {
  if (!heads || heads.length === 0 || !A.hasHeads(doc, [...heads])) return A.getAllChanges(doc);
  return A.getChanges(A.view(doc, [...heads]), doc);
}

/** Applies changes from a peer; changes already present are ignored. */
export function mergeChanges<T>(doc: A.Doc<T>, changes: readonly Uint8Array[]): A.Doc<T> {
  if (changes.length === 0) return doc;
  return A.applyChanges(doc, [...changes])[0];
}

export function encodeChanges(changes: readonly Uint8Array[]): string[] {
  return changes.map((c) => Buffer.from(c).toString("base64"));
}

export function decodeChanges(encoded: readonly string[]): Uint8Array[] {
  return encoded.map((s) => {
    if (typeof s !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(s))
      throw new TypeError("change must be base64");
    return new Uint8Array(Buffer.from(s, "base64"));
  });
}

/** JSON with sorted keys, so two equal documents print the same text. */
export function stableJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object" && !(v instanceof Uint8Array)) {
    return Object.fromEntries(
      Object.keys(v as object)
        .sort()
        .map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}

export interface ReplayResult {
  /** Each order tried, as indexes into the change sets. */
  orders: number[][];
  /** The document after each order, as stable JSON. */
  states: string[];
  converged: boolean;
  /** The state every order reached (the first one's, if they differ). */
  final: string;
}

/**
 * Applies the change sets in every order (up to `maxOrders`, default all orders
 * for up to 6 sets) on top of `base` and reports whether they all agree.
 */
export function replayOrders(
  changeSets: readonly (readonly Uint8Array[])[],
  opts: { base?: Uint8Array | null; maxOrders?: number } = {},
): ReplayResult {
  const orders = permutations(changeSets.length, opts.maxOrders ?? 720);
  const states = orders.map((order) => {
    let doc = opts.base ? A.load<unknown>(opts.base) : A.init<unknown>();
    for (const i of order) doc = mergeChanges(doc, changeSets[i]!);
    return stableJson(A.toJS(doc));
  });
  const final = states[0] ?? stableJson({});
  return { orders, states, converged: states.every((s) => s === final), final };
}

function permutations(n: number, max: number): number[][] {
  const out: number[][] = [];
  const walk = (prefix: number[], rest: number[]) => {
    if (out.length >= max) return;
    if (rest.length === 0) {
      out.push(prefix);
      return;
    }
    for (let i = 0; i < rest.length; i++)
      walk([...prefix, rest[i]!], [...rest.slice(0, i), ...rest.slice(i + 1)]);
  };
  walk(
    [],
    Array.from({ length: n }, (_, i) => i),
  );
  return out;
}
