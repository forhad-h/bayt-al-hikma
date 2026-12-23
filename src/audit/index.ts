/**
 * Hash-chained audit log (al-Idrisi Plan 16, Nizam Plan 15).
 *
 * Each row's hash is `sha256(prevHash + "\n" + canonicalJson(record))`, hex.
 * Altering a row's content breaks its own hash; deleting or reordering rows
 * breaks the next row's link. Pair it with a database role that may only
 * INSERT, so the chain records tampering and the role prevents most of it.
 *
 * Storage-agnostic: callers choose the record's fields (action, actor,
 * resource, outcome, time) and keep `prevHash` / `hash` beside them. Appends
 * must be serialised (one writer at a time, e.g. a Postgres advisory lock),
 * or two rows will claim the same previous hash.
 *
 * Uses Web Crypto (`globalThis.crypto.subtle`), so it runs in Node 22+,
 * browsers and Deno alike; hashing is therefore async.
 */

/** A row's content, as hashed. Values must be JSON-like (Dates become ISO strings). */
export type AuditRecord = Readonly<Record<string, unknown>>;

export interface ChainedAuditRow {
  /** The previous row's hash; null only for the first row. */
  readonly prevHash: string | null;
  readonly hash: string;
  readonly record: AuditRecord;
}

export type AuditChainCheck =
  | { readonly ok: true; readonly count: number }
  | {
      readonly ok: false;
      /** Zero-based position of the first bad row. */
      readonly index: number;
      /**
       * `hash_mismatch`: the row's content no longer matches its hash.
       * `broken_link`: its prevHash isn't the previous row's hash (a row
       * was removed, reordered or inserted). `genesis`: the first row
       * checked has a prevHash although none was expected.
       */
      readonly reason: "hash_mismatch" | "broken_link" | "genesis";
    };

const subtle = () => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error("bayt-al-hikma/audit needs Web Crypto (globalThis.crypto.subtle)");
  return s;
};

function normalize(value: unknown): unknown {
  if (value === null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map((v) => (v === undefined ? null : normalize(v)));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as object).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = normalize(v);
    }
    return out;
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new TypeError("audit records cannot hold NaN or Infinity");
  }
  if (typeof value === "function" || typeof value === "symbol") {
    throw new TypeError(`audit records cannot hold a ${typeof value}`);
  }
  return value;
}

/**
 * JSON with object keys sorted at every level, `undefined` fields dropped,
 * Dates as ISO strings and bigints as decimal strings: the same record always
 * gives the same bytes, whatever order its fields were set in.
 */
export function canonicalJson(record: unknown): string {
  return JSON.stringify(normalize(record));
}

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The hash for a row whose previous row's hash is `prevHash` (null for the first row). */
export async function auditHash(prevHash: string | null, record: AuditRecord): Promise<string> {
  const bytes = new TextEncoder().encode(`${prevHash ?? ""}\n${canonicalJson(record)}`);
  return hex(await subtle().digest("SHA-256", bytes));
}

/** Chains `record` after the row whose hash is `prevHash`. */
export async function chainAuditRecord(
  prevHash: string | null,
  record: AuditRecord,
): Promise<ChainedAuditRow> {
  return { prevHash, hash: await auditHash(prevHash, record), record };
}

/**
 * Checks rows in chain order. With `anchor` (the hash of the row before the
 * first one given), a slice from the middle of the chain can be checked;
 * without it the first row must start the chain.
 */
export async function verifyAuditChain(
  rows: Iterable<ChainedAuditRow> | AsyncIterable<ChainedAuditRow>,
  anchor: string | null = null,
): Promise<AuditChainCheck> {
  let expected = anchor;
  let index = 0;
  for await (const row of rows) {
    if (row.prevHash !== expected) {
      return {
        ok: false,
        index,
        reason: index === 0 && anchor === null ? "genesis" : "broken_link",
      };
    }
    if ((await auditHash(row.prevHash, row.record)) !== row.hash) {
      return { ok: false, index, reason: "hash_mismatch" };
    }
    expected = row.hash;
    index += 1;
  }
  return { ok: true, count: index };
}
