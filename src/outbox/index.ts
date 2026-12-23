/**
 * Transactional outbox relay, with no dependency on a database or broker client.
 *
 * A service writes its state change and an outbox row in one database transaction.
 * The relay moves outbox rows to the broker exactly once:
 *
 * 1. It reads unpublished rows in id order.
 * 2. It publishes them and a marker naming their ids in one broker transaction
 *    (for Kafka: a transactional producer, the marker on a small compacted topic).
 * 3. It marks the rows published in the database.
 *
 * A crash between 2 and 3 leaves rows that look unpublished but are already on the
 * broker. On start, `recover()` reads the last committed marker and marks its rows,
 * so they are not sent again. A crash before 2 commits aborts the broker
 * transaction, and the rows go out on the next run. Readers must read committed
 * data only (Kafka: `isolation.level=read_committed`, the kafkajs default).
 *
 * Run one relay at a time (for example behind a Postgres advisory lock); a broker
 * transaction id that fences an older producer covers a stalled one coming back.
 */

/** One outbox row, as the store hands it out. Ids are strings so BIGINT survives. */
export interface OutboxRecord {
  id: string;
  topic: string;
  key: string | null;
  payload: string;
  headers: Record<string, string>;
}

/** What the relay writes with each batch, so a restart knows what was committed. */
export interface RelayMarker {
  ids: string[];
  at: string;
}

export interface OutboxStore {
  /** Unpublished rows, lowest id first. */
  pending(limit: number): Promise<OutboxRecord[]>;
  /** Marks rows published. Must be idempotent. */
  markPublished(ids: readonly string[]): Promise<void>;
}

export interface OutboxSink {
  /** Publishes the records and the marker atomically, or neither. */
  publish(records: readonly OutboxRecord[], marker: RelayMarker): Promise<void>;
  /** The marker of the newest committed publish, or null when there is none. */
  lastMarker(): Promise<RelayMarker | null>;
}

export interface OutboxRelayHooks {
  /** Runs after the broker commit and before the database mark (crash tests use it). */
  afterPublish?: (records: readonly OutboxRecord[]) => void | Promise<void>;
  /** Runs before the broker publish. */
  beforePublish?: (records: readonly OutboxRecord[]) => void | Promise<void>;
}

export interface OutboxRelayOptions {
  batchSize?: number;
  now?: () => Date;
  hooks?: OutboxRelayHooks;
}

export interface OutboxRelayStats {
  batches: number;
  published: number;
  recovered: number;
}

export class OutboxRelay {
  readonly stats: OutboxRelayStats = { batches: 0, published: 0, recovered: 0 };
  private readonly batchSize: number;
  private readonly now: () => Date;
  private readonly hooks: OutboxRelayHooks;

  constructor(
    private readonly store: OutboxStore,
    private readonly sink: OutboxSink,
    opts: OutboxRelayOptions = {},
  ) {
    this.batchSize = opts.batchSize ?? 500;
    if (!Number.isInteger(this.batchSize) || this.batchSize < 1)
      throw new RangeError("batchSize must be a positive integer");
    this.now = opts.now ?? (() => new Date());
    this.hooks = opts.hooks ?? {};
  }

  /** Marks the rows of the last committed batch published. Call once before `runOnce`. */
  async recover(): Promise<number> {
    const marker = await this.sink.lastMarker();
    if (!marker || marker.ids.length === 0) return 0;
    await this.store.markPublished(marker.ids);
    this.stats.recovered += marker.ids.length;
    return marker.ids.length;
  }

  /** Publishes one batch. Returns how many rows went out (0 when nothing waits). */
  async runOnce(): Promise<number> {
    const records = await this.store.pending(this.batchSize);
    if (records.length === 0) return 0;
    const ids = records.map((r) => r.id);
    await this.hooks.beforePublish?.(records);
    await this.sink.publish(records, { ids, at: this.now().toISOString() });
    await this.hooks.afterPublish?.(records);
    await this.store.markPublished(ids);
    this.stats.batches += 1;
    this.stats.published += records.length;
    return records.length;
  }

  /** Recovers, then publishes until the signal aborts, sleeping `idleMs` when idle. */
  async run(signal: AbortSignal, idleMs = 200): Promise<void> {
    await this.recover();
    while (!signal.aborted) {
      const n = await this.runOnce();
      if (n === 0) await sleep(idleMs, signal);
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Encodes a marker compactly: consecutive ids become ranges ("1-500,503"). */
export function encodeMarker(marker: RelayMarker): string {
  return JSON.stringify({ ids: compressIds(marker.ids), at: marker.at });
}

export function decodeMarker(text: string): RelayMarker {
  const raw = JSON.parse(text) as { ids?: unknown; at?: unknown };
  if (typeof raw.ids !== "string" || typeof raw.at !== "string")
    throw new TypeError("not a relay marker");
  return { ids: expandIds(raw.ids), at: raw.at };
}

export function compressIds(ids: readonly string[]): string {
  const nums = ids.map((s) => {
    if (!/^\d+$/.test(s)) throw new TypeError(`outbox id must be a non-negative integer: ${s}`);
    return BigInt(s);
  });
  nums.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const parts: string[] = [];
  let i = 0;
  while (i < nums.length) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1]! - nums[j]! <= 1n) j++;
    parts.push(nums[i] === nums[j] ? `${nums[i]}` : `${nums[i]}-${nums[j]}`);
    i = j + 1;
  }
  return parts.join(",");
}

export function expandIds(text: string): string[] {
  if (text === "") return [];
  const out: string[] = [];
  for (const part of text.split(",")) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) throw new TypeError(`bad id range: ${part}`);
    const from = BigInt(m[1]!);
    const to = m[2] ? BigInt(m[2]) : from;
    if (to < from || to - from > 1_000_000n) throw new RangeError(`bad id range: ${part}`);
    for (let n = from; n <= to; n++) out.push(n.toString());
  }
  return [...new Set(out)];
}

/** Postgres DDL for an outbox table this relay can drive. */
export const POSTGRES_OUTBOX_DDL = `CREATE TABLE IF NOT EXISTS outbox (
  id           BIGSERIAL PRIMARY KEY,
  topic        TEXT NOT NULL,
  msg_key      TEXT,
  payload      TEXT NOT NULL,
  headers      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS outbox_unpublished ON outbox (id) WHERE published_at IS NULL;`;
