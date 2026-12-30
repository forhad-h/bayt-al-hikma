/**
 * Ships a service's log lines to the Collector as OTLP/HTTP JSON (`/v1/logs`), so
 * application logs land next to traces and metrics and alerts can watch them. A
 * writable stream that takes newline-delimited JSON as pino writes it, which a
 * service adds beside stdout (`pino.multistream`); no OpenTelemetry logs SDK and no
 * dependency. Lines are batched (up to `maxBatch` or every `flushMs`); a failed send
 * is dropped after one retry and counted, and stdout keeps the line either way, so
 * logging never blocks or breaks the service.
 *
 * pino's fields map to OTLP: `time` to the timestamp, `level` to the severity
 * (10 trace ... 60 fatal), `msg` to the body, `trace_id` and `span_id` (or
 * `traceId`/`spanId`) to the record's trace, and the remaining fields to attributes
 * (objects as JSON text).
 */
import { Writable } from "node:stream";

import { telemetryResourceAttributes, type TelemetrySettings } from "./index.js";

export interface OtlpLogStreamOptions {
  /** Send when this many lines wait. @default 200 */
  readonly maxBatch?: number;
  /** Send at least this often while lines wait (ms). @default 1000 */
  readonly flushMs?: number;
  /** Drop lines beyond this many waiting (the Collector is down). @default 10000 */
  readonly maxQueue?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface OtlpLogStats {
  sent: number;
  dropped: number;
  failedSends: number;
}

/** pino's numeric levels to OTLP severity numbers and texts. */
export function severityOf(level: unknown): { number: number; text: string } {
  const l = typeof level === "number" ? level : Number.NaN;
  if (l >= 60) return { number: 21, text: "FATAL" };
  if (l >= 50) return { number: 17, text: "ERROR" };
  if (l >= 40) return { number: 13, text: "WARN" };
  if (l >= 30) return { number: 9, text: "INFO" };
  if (l >= 20) return { number: 5, text: "DEBUG" };
  if (l >= 10) return { number: 1, text: "TRACE" };
  if (typeof level === "string") {
    const t = level.toUpperCase();
    const n = { TRACE: 1, DEBUG: 5, INFO: 9, WARN: 13, WARNING: 13, ERROR: 17, FATAL: 21 }[t];
    if (n) return { number: n, text: t === "WARNING" ? "WARN" : t };
  }
  return { number: 0, text: "UNSPECIFIED" };
}

type AnyValue =
  { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };

const anyValue = (v: unknown): AnyValue => {
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { boolValue: v };
  if (typeof v === "number")
    return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  return { stringValue: JSON.stringify(v) ?? String(v) };
};

const HEX = (n: number) => new RegExp(`^[0-9a-f]{${n}}$`);
const TRACE_ID = HEX(32);
const SPAN_ID = HEX(16);
const SKIP = new Set([
  "time",
  "level",
  "msg",
  "message",
  "trace_id",
  "traceId",
  "span_id",
  "spanId",
  "trace_flags",
  "v",
]);

/** One pino JSON line as an OTLP log record, or null when it isn't a JSON object. */
export function toLogRecord(
  line: string,
  now: () => number = Date.now,
): Record<string, unknown> | null {
  let o: unknown;
  try {
    o = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) return null;
  const rec = o as Record<string, unknown>;
  const ms =
    typeof rec.time === "number"
      ? rec.time
      : typeof rec.time === "string"
        ? Date.parse(rec.time)
        : Number.NaN;
  const sev = severityOf(rec.level);
  const body = rec.msg ?? rec.message;
  const out: Record<string, unknown> = {
    timeUnixNano: `${BigInt(Math.trunc(Number.isFinite(ms) ? ms : now())) * 1_000_000n}`,
    observedTimeUnixNano: `${BigInt(Math.trunc(now())) * 1_000_000n}`,
    severityNumber: sev.number,
    severityText: sev.text,
    body: anyValue(typeof body === "string" ? body : (body ?? "")),
    attributes: Object.entries(rec)
      .filter(([k, v]) => !SKIP.has(k) && v !== undefined && v !== null)
      .map(([key, v]) => ({ key, value: anyValue(v) })),
  };
  const traceId = rec.trace_id ?? rec.traceId;
  const spanId = rec.span_id ?? rec.spanId;
  if (typeof traceId === "string" && TRACE_ID.test(traceId)) out.traceId = traceId;
  if (typeof spanId === "string" && SPAN_ID.test(spanId)) out.spanId = spanId;
  return out;
}

export class OtlpLogStream extends Writable {
  readonly stats: OtlpLogStats = { sent: 0, dropped: 0, failedSends: 0 };
  private queue: Record<string, unknown>[] = [];
  private partial = "";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sending: Promise<void> | null = null;
  private readonly url: string;
  private readonly resource: { attributes: { key: string; value: AnyValue }[] };
  private readonly maxBatch: number;
  private readonly flushMs: number;
  private readonly maxQueue: number;
  private readonly fetchImpl: typeof fetch;

  constructor(settings: TelemetrySettings, options: OtlpLogStreamOptions = {}) {
    super({ decodeStrings: false });
    this.url = `${settings.otlpEndpoint.replace(/\/$/, "")}/v1/logs`;
    this.resource = {
      attributes: Object.entries(telemetryResourceAttributes(settings)).map(([key, v]) => ({
        key,
        value: anyValue(v),
      })),
    };
    this.maxBatch = options.maxBatch ?? 200;
    this.flushMs = options.flushMs ?? 1000;
    this.maxQueue = options.maxQueue ?? 10_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  override _write(chunk: unknown, _enc: BufferEncoding, done: (err?: Error | null) => void): void {
    const text = this.partial + (typeof chunk === "string" ? chunk : String(chunk));
    const lines = text.split("\n");
    this.partial = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const rec = toLogRecord(line);
      if (!rec) continue;
      if (this.queue.length >= this.maxQueue) {
        this.stats.dropped += 1;
        continue;
      }
      this.queue.push(rec);
    }
    if (this.queue.length >= this.maxBatch) void this.flush();
    else if (this.queue.length > 0 && !this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, this.flushMs);
      this.timer.unref?.();
    }
    done();
  }

  override _final(done: (err?: Error | null) => void): void {
    this.flush().then(() => done(), done);
  }

  /** Sends what waits, one request at a time. */
  async flush(): Promise<void> {
    while (this.sending) await this.sending;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.queue.length === 0) return;
    const batch = this.queue.splice(0, this.maxBatch);
    this.sending = this.send(batch).finally(() => (this.sending = null));
    await this.sending;
    if (this.queue.length > 0) await this.flush();
  }

  private async send(logRecords: Record<string, unknown>[]): Promise<void> {
    const body = JSON.stringify({
      resourceLogs: [
        {
          resource: this.resource,
          scopeLogs: [{ scope: { name: "bayt-al-hikma/logs" }, logRecords }],
        },
      ],
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await this.fetchImpl(this.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          this.stats.sent += logRecords.length;
          return;
        }
      } catch {
        // retried once, then dropped
      }
    }
    this.stats.failedSends += 1;
    this.stats.dropped += logRecords.length;
  }
}
