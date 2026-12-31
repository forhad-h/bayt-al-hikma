/**
 * Multi-region helpers, with no dependency on an HTTP or Kafka client.
 *
 * Clients: `EndpointPool` keeps a list of regional endpoints in priority order,
 * health-checks them on a timer and names the one to use. A request that fails on
 * the network marks its endpoint down at once, so a client fails over on its next
 * request instead of waiting for the next health check. `withFailover` runs a
 * request against the active endpoint and moves down the list when it throws.
 *
 * Brokers: `mirrorMaker2Properties` writes a Kafka MirrorMaker 2 configuration that
 * copies the named topics between every pair of regions (active-active), and
 * `regionalTopics` lists the topics a consumer in one region reads: its own and the
 * copies of the other regions' (`<region>.<topic>`, MirrorMaker 2's default naming).
 *
 * Records every region may change: `compareVersions` and `supersedes` decide which
 * change wins (last writer wins, ties to the larger region name), for a whole
 * record or, with `mergeFieldVersions`, field by field.
 */

/** One regional endpoint. Lower `priority` is preferred; ties keep list order. */
export interface Endpoint {
  name: string;
  url: string;
  priority?: number;
}

/** Answers whether an endpoint can take traffic. Resolve false or throw for no. */
export type HealthCheck<E extends Endpoint> = (
  endpoint: E,
  signal: AbortSignal,
) => Promise<boolean>;

export interface SwitchEvent<E extends Endpoint> {
  from: E | undefined;
  to: E;
  /** `failover` when the active endpoint went down, `failback` when a preferred one came back. */
  reason: "failover" | "failback";
  at: number;
  detail?: string;
}

export interface EndpointPoolOptions<E extends Endpoint> {
  check: HealthCheck<E>;
  /** Time between health-check rounds. Default 2,000 ms. */
  intervalMs?: number;
  /** A check that takes longer counts as failed. Default 1,500 ms. */
  timeoutMs?: number;
  /** Failed checks in a row before an endpoint is marked down. Default 2. */
  failAfter?: number;
  /** Passed checks in a row before a down endpoint is marked up again. Default 3. */
  recoverAfter?: number;
  /** Move back to a preferred endpoint once it is up again. Default true. */
  failback?: boolean;
  now?: () => number;
  onSwitch?: (event: SwitchEvent<E>) => void;
}

export interface EndpointStatus {
  name: string;
  url: string;
  healthy: boolean;
  active: boolean;
  lastError?: string;
}

interface State {
  healthy: boolean;
  passes: number;
  fails: number;
  lastError?: string;
}

export class EndpointPool<E extends Endpoint> {
  private readonly endpoints: E[];
  private readonly states = new Map<E, State>();
  private readonly opts: Required<Omit<EndpointPoolOptions<E>, "onSwitch">> &
    Pick<EndpointPoolOptions<E>, "onSwitch">;
  private active: E;
  private timer: ReturnType<typeof setInterval> | undefined;
  private checking = false;
  /** Every switch so far, oldest first. */
  readonly switches: SwitchEvent<E>[] = [];

  constructor(endpoints: readonly E[], opts: EndpointPoolOptions<E>) {
    if (endpoints.length === 0) throw new Error("EndpointPool needs at least one endpoint");
    const names = new Set(endpoints.map((e) => e.name));
    if (names.size !== endpoints.length) throw new Error("endpoint names must be unique");
    // Stable sort: priority first, then the order given.
    this.endpoints = endpoints
      .map((e, i) => ({ e, i }))
      .sort((a, b) => (a.e.priority ?? 0) - (b.e.priority ?? 0) || a.i - b.i)
      .map(({ e }) => e);
    for (const e of this.endpoints) this.states.set(e, { healthy: true, passes: 0, fails: 0 });
    this.opts = {
      intervalMs: 2_000,
      timeoutMs: 1_500,
      failAfter: 2,
      recoverAfter: 3,
      failback: true,
      now: Date.now,
      ...opts,
    };
    this.active = this.endpoints[0]!;
  }

  /** The endpoint to send to now. With every endpoint down it stays on the last active one. */
  current(): E {
    return this.active;
  }

  /** Up endpoints in priority order, the active one first, then the down ones (for a last try). */
  ordered(): E[] {
    const up = this.endpoints.filter((e) => this.states.get(e)!.healthy);
    const down = this.endpoints.filter((e) => !this.states.get(e)!.healthy);
    const rest = up.filter((e) => e !== this.active);
    return this.states.get(this.active)!.healthy
      ? [this.active, ...rest, ...down]
      : [...up, ...down];
  }

  /** A request to this endpoint failed on the network: mark it down now and fail over. */
  markFailed(endpoint: E, error?: unknown): void {
    const s = this.stateOf(endpoint);
    s.healthy = false;
    s.passes = 0;
    s.fails = Math.max(s.fails, this.opts.failAfter);
    s.lastError = error === undefined ? "request failed" : String(error);
    this.reselect(s.lastError);
  }

  /** A request to this endpoint worked. Only clears its failure count; coming back up takes passing checks. */
  markOk(endpoint: E): void {
    const s = this.stateOf(endpoint);
    if (s.healthy) s.fails = 0;
  }

  /** Runs one round of health checks on every endpoint, in parallel. */
  async checkAll(): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    try {
      await Promise.all(this.endpoints.map((e) => this.checkOne(e)));
      this.reselect("health check");
    } finally {
      this.checking = false;
    }
  }

  /** Starts checking every `intervalMs`. The timer does not keep the process alive. */
  start(): this {
    if (!this.timer) {
      this.timer = setInterval(() => void this.checkAll(), this.opts.intervalMs);
      (this.timer as { unref?: () => void }).unref?.();
      void this.checkAll();
    }
    return this;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  status(): EndpointStatus[] {
    return this.endpoints.map((e) => {
      const s = this.states.get(e)!;
      return {
        name: e.name,
        url: e.url,
        healthy: s.healthy,
        active: e === this.active,
        ...(s.lastError ? { lastError: s.lastError } : {}),
      };
    });
  }

  private stateOf(endpoint: E): State {
    const s = this.states.get(endpoint);
    if (!s) throw new Error(`unknown endpoint ${endpoint.name}`);
    return s;
  }

  private async checkOne(e: E): Promise<void> {
    const s = this.states.get(e)!;
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ok = false;
    let error: string | undefined;
    try {
      ok = await Promise.race([
        this.opts.check(e, ac.signal),
        new Promise<boolean>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`health check timed out after ${this.opts.timeoutMs} ms`));
            ac.abort();
          }, this.opts.timeoutMs);
        }),
      ]);
      if (!ok) error = "health check failed";
    } catch (err) {
      ok = false;
      error = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timer);
    }
    if (ok) {
      s.fails = 0;
      s.passes += 1;
      if (!s.healthy && s.passes >= this.opts.recoverAfter) {
        s.healthy = true;
        delete s.lastError;
      }
    } else {
      s.passes = 0;
      s.fails += 1;
      s.lastError = error;
      if (s.healthy && s.fails >= this.opts.failAfter) s.healthy = false;
    }
  }

  private reselect(detail: string): void {
    const best = this.endpoints.find((e) => this.states.get(e)!.healthy);
    if (!best || best === this.active) return;
    const activeUp = this.states.get(this.active)!.healthy;
    // With the active one up, `best` is a preferred endpoint that came back.
    if (activeUp && !this.opts.failback) return;
    const event: SwitchEvent<E> = {
      from: this.active,
      to: best,
      reason: activeUp ? "failback" : "failover",
      at: this.opts.now(),
      detail: activeUp
        ? `${best.name} is up again`
        : `${this.active.name} down: ${this.states.get(this.active)!.lastError ?? detail}`,
    };
    this.active = best;
    this.switches.push(event);
    this.opts.onSwitch?.(event);
  }
}

export class AllEndpointsFailed extends AggregateError {
  constructor(errors: unknown[]) {
    super(errors, `every endpoint failed: ${errors.map(String).join("; ")}`);
    this.name = "AllEndpointsFailed";
  }
}

/**
 * Runs `request` against the pool's endpoints in order until one does not throw.
 * A throw marks that endpoint down (so the pool fails over for everyone using it),
 * unless `shouldFailOver` says the error is not the endpoint's fault.
 */
export async function withFailover<E extends Endpoint, T>(
  pool: EndpointPool<E>,
  request: (endpoint: E) => Promise<T>,
  shouldFailOver: (error: unknown) => boolean = () => true,
): Promise<{ endpoint: E; result: T }> {
  const errors: unknown[] = [];
  for (const endpoint of pool.ordered()) {
    try {
      const result = await request(endpoint);
      pool.markOk(endpoint);
      return { endpoint, result };
    } catch (err) {
      if (!shouldFailOver(err)) throw err;
      pool.markFailed(endpoint, err);
      errors.push(err);
    }
  }
  throw new AllEndpointsFailed(errors);
}

/** A health check that GETs `<endpoint.url origin><path>` with fetch and passes on 2xx. */
export function httpHealthCheck<E extends Endpoint>(
  path = "/readyz",
  fetchImpl: typeof fetch = fetch,
): HealthCheck<E> {
  return async (e, signal) => {
    const res = await fetchImpl(new URL(path, e.url), { signal });
    await res.body?.cancel();
    return res.ok;
  };
}

/** Parses `name=url,name=url` (or bare urls, named r1, r2, ...) into endpoints in that priority. */
export function parseEndpoints(list: string): Endpoint[] {
  return list
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((item, i) => {
      const eq = item.indexOf("=");
      const named = eq > 0 && !item.slice(0, eq).includes(":");
      const name = named ? item.slice(0, eq) : `r${i + 1}`;
      const url = named ? item.slice(eq + 1) : item;
      new URL(url); // throws on a malformed one
      return { name, url, priority: i };
    });
}

// ---------------------------------------------------------------------------
// Kafka MirrorMaker 2

const REGION_NAME = /^[a-z][a-z0-9-]{0,30}$/;

/** The name MirrorMaker 2's DefaultReplicationPolicy gives a copy of `topic` from `sourceRegion`. */
export function mirroredTopic(sourceRegion: string, topic: string, separator = "."): string {
  return `${sourceRegion}${separator}${topic}`;
}

/**
 * The topics a consumer in `localRegion` reads to see every region's records: the
 * local topic and the copies of it from every other region.
 */
export function regionalTopics(
  topic: string,
  localRegion: string,
  regions: readonly string[],
  separator = ".",
): string[] {
  return [
    topic,
    ...regions.filter((r) => r !== localRegion).map((r) => mirroredTopic(r, topic, separator)),
  ];
}

/** The region a record came from, given the topic it was read on: `localRegion` for the local topic. */
export function sourceRegionOf(
  topicName: string,
  topic: string,
  localRegion: string,
  separator = ".",
): string {
  if (topicName === topic) return localRegion;
  const suffix = `${separator}${topic}`;
  if (topicName.endsWith(suffix)) return topicName.slice(0, -suffix.length);
  throw new Error(`${topicName} is neither ${topic} nor a copy of it`);
}

export interface MirrorTopology {
  /** Region name to that region's bootstrap servers. */
  clusters: Record<string, string>;
  /** Exact topic names to copy between every pair of regions. */
  topics: readonly string[];
  /** Replication factor of the copies and of MirrorMaker 2's own topics. Default 3. */
  replicationFactor?: number;
  /** How often MirrorMaker 2 looks for new topics and partitions, in seconds. Default 10. */
  refreshSeconds?: number;
  /** Translate consumer group offsets into the other regions, so a group can move region. Default true. */
  syncGroupOffsets?: boolean;
  /** Extra properties, written last (they win). */
  extra?: Record<string, string | number | boolean>;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A MirrorMaker 2 properties file (dedicated mode, `connect-mirror-maker.sh`) that
 * copies `topics` from every region to every other one. Only the exact topic names
 * are copied, so the copies (`a.telemetry.raw`) never travel on and loop. Run one
 * MirrorMaker 2 per region with `--clusters <region>`: each then pulls the other
 * regions' topics into its own, and losing a region stops only the copies into it.
 */
export function mirrorMaker2Properties(t: MirrorTopology): string {
  const regions = Object.keys(t.clusters);
  if (regions.length < 2) throw new Error("mirroring needs at least two regions");
  for (const r of regions)
    if (!REGION_NAME.test(r))
      throw new Error(`bad region name ${JSON.stringify(r)} (lower case, digits, dashes)`);
  if (t.topics.length === 0) throw new Error("name at least one topic to mirror");
  const rf = t.replicationFactor ?? 3;
  const topics = t.topics.map(escapeRegex).join(",");
  const lines: string[] = [
    "# Written by bayt-al-hikma/failover mirrorMaker2Properties.",
    `clusters = ${regions.join(", ")}`,
    ...regions.map((r) => `${r}.bootstrap.servers = ${t.clusters[r]}`),
    "",
    ...regions.flatMap((src) =>
      regions
        .filter((dst) => dst !== src)
        .flatMap((dst) => [`${src}->${dst}.enabled = true`, `${src}->${dst}.topics = ${topics}`]),
    ),
    "",
    "replication.policy.class = org.apache.kafka.connect.mirror.DefaultReplicationPolicy",
    `replication.factor = ${rf}`,
    `checkpoints.topic.replication.factor = ${rf}`,
    `heartbeats.topic.replication.factor = ${rf}`,
    `offset-syncs.topic.replication.factor = ${rf}`,
    `offset.storage.replication.factor = ${rf}`,
    `status.storage.replication.factor = ${rf}`,
    `config.storage.replication.factor = ${rf}`,
    `refresh.topics.interval.seconds = ${t.refreshSeconds ?? 10}`,
    `sync.group.offsets.enabled = ${t.syncGroupOffsets ?? true}`,
    "emit.checkpoints.interval.seconds = 5",
    "sync.topic.acls.enabled = false",
    // Start from the oldest record, so nothing written before a copy starts is skipped.
    "consumer.auto.offset.reset = earliest",
  ];
  const extra = Object.entries(t.extra ?? {});
  if (extra.length) lines.push("", ...extra.map(([k, v]) => `${k} = ${v}`));
  return `${lines.join("\n")}\n`;
}

/**
 * Last-writer-wins for records every region may change (active-active): each change
 * carries the time it was made and the region that made it, and a region applies a
 * change it receives only when it is newer than the last one it applied or made for
 * that record. Ties on time go to the larger region name, so every region picks the
 * same winner whatever order the changes arrive in. A delete is a change too: keep
 * its version (a tombstone), or a late copy of an older update brings the record back.
 */
export interface ChangeVersion {
  /** When the change was made: an ISO 8601 time or epoch milliseconds. */
  at: string | number | Date;
  /** The region that made it. */
  origin: string;
}

function epochMs(at: ChangeVersion["at"]): number {
  const ms = at instanceof Date ? at.getTime() : typeof at === "number" ? at : Date.parse(at);
  if (!Number.isFinite(ms)) throw new Error(`not a time: ${String(at)}`);
  return ms;
}

/** Negative when `a` is older than `b`, positive when newer, 0 for the same version. */
export function compareVersions(a: ChangeVersion, b: ChangeVersion): number {
  const d = epochMs(a.at) - epochMs(b.at);
  if (d !== 0) return d;
  return a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0;
}

/** Whether `incoming` should replace what was last applied (`current`; none applies anything). */
export function supersedes(
  incoming: ChangeVersion,
  current: ChangeVersion | null | undefined,
): boolean {
  return !current || compareVersions(incoming, current) > 0;
}

/**
 * Field-level last writer wins, for records whose fields different regions may
 * change at once (one region renames a geofence while another switches it off:
 * both changes survive). Each field carries the version of the last change to it.
 */
export type FieldVersions = Record<string, ChangeVersion>;

/**
 * Which fields of an incoming copy to take: those whose version is newer than
 * this side's version of the same field. A field this side has no version for
 * counts as `localDefault` (the whole record's version, say, for records
 * written before fields had versions), or as never written when that is null.
 * A field the incoming copy has no version for is never taken. Returns the
 * fields to take and the merged versions.
 */
export function mergeFieldVersions(
  local: FieldVersions,
  incoming: FieldVersions,
  localDefault: ChangeVersion | null = null,
): { take: string[]; versions: FieldVersions } {
  const versions: FieldVersions = { ...local };
  const take: string[] = [];
  for (const [field, version] of Object.entries(incoming)) {
    if (supersedes(version, local[field] ?? localDefault)) {
      take.push(field);
      versions[field] = version;
    }
  }
  return { take: take.sort(), versions };
}

/** The newest of a set of field versions (null for none). */
export function newestVersion(versions: FieldVersions): ChangeVersion | null {
  let newest: ChangeVersion | null = null;
  for (const v of Object.values(versions))
    if (!newest || compareVersions(v, newest) > 0) newest = v;
  return newest;
}

/**
 * The fields whose values differ between two flat records (compared as JSON, so
 * nested objects and arrays compare by content). A field present on one side
 * only counts as changed.
 */
export function changedFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  const out: string[] = [];
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null)) out.push(k);
  }
  return out.sort();
}
