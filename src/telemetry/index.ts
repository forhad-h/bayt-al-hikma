/**
 * Telemetry helpers every platform can use without the SDK (`@opentelemetry/api`
 * only): settings from the standard `OTEL_*` variables, the shared resource
 * attributes, and `withSpan`. Without a started SDK every call is a no-op, so
 * libraries can instrument freely. Start the SDK with
 * `bayt-al-hikma/telemetry-node`.
 *
 * Apps only ever speak OTLP to an OpenTelemetry Collector; which backend the
 * Collector forwards to is deployment configuration, never app code.
 *
 * Built with al-Idrisi Plan 06; Ibn Majid 14, Nizam al-Mulk 18 and
 * Ibn al-Haytham 14 plan the same.
 */
import {
  SpanStatusCode,
  TraceFlags,
  context,
  metrics,
  trace,
  type Attributes,
  type Context,
  type Meter,
  type Span,
  type Tracer,
} from "@opentelemetry/api";

export type { Attributes, Meter, Span, Tracer };

/** Where spans and metrics go: an OTLP/HTTP Collector, stdout, or nowhere. */
export type TelemetryExporter = "otlp" | "console" | "none";

export interface TelemetrySettings {
  readonly serviceName: string;
  readonly serviceVersion?: string;
  /** `service.namespace`, the platform: `idrisi`, `majid`, … */
  readonly namespace?: string;
  /** `deployment.environment.name`: development, staging, production. */
  readonly environment?: string;
  readonly exporter: TelemetryExporter;
  /** OTLP/HTTP base URL of the Collector, e.g. `http://localhost:4318`. */
  readonly otlpEndpoint: string;
  /** How often metrics are exported. @default 15000 */
  readonly metricIntervalMs: number;
  /** Extra attributes from `OTEL_RESOURCE_ATTRIBUTES`. */
  readonly extraAttributes: Readonly<Record<string, string>>;
}

export class TelemetryConfigError extends Error {
  override readonly name = "TelemetryConfigError";
}

type Env = Readonly<Record<string, string | undefined>>;

/** `k1=v1,k2=v2` (values percent-decoded), as the OpenTelemetry spec writes it. */
export function parseResourceAttributes(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of (raw ?? "").split(",")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const key = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Settings from the standard variables: `OTEL_SERVICE_NAME`,
 * `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_RESOURCE_ATTRIBUTES`,
 * `OTEL_TRACES_EXPORTER` (otlp, console or none), `OTEL_SDK_DISABLED`,
 * `OTEL_METRIC_EXPORT_INTERVAL`. `defaults` fills what the environment
 * leaves out. With no endpoint and no exporter set, nothing is exported.
 */
export function telemetrySettingsFromEnv(
  env: Env,
  defaults: Pick<TelemetrySettings, "serviceName"> & Partial<TelemetrySettings>,
): TelemetrySettings {
  const read = (name: string) => env[name]?.trim() || undefined;
  const extra = parseResourceAttributes(read("OTEL_RESOURCE_ATTRIBUTES"));
  const endpoint = read("OTEL_EXPORTER_OTLP_ENDPOINT") ?? defaults.otlpEndpoint;
  let exporter: TelemetryExporter =
    (read("OTEL_TRACES_EXPORTER") as TelemetryExporter | undefined) ??
    defaults.exporter ??
    (endpoint ? "otlp" : "none");
  if (!["otlp", "console", "none"].includes(exporter)) {
    throw new TelemetryConfigError(
      `OTEL_TRACES_EXPORTER must be otlp, console or none, got ${JSON.stringify(exporter)}`,
    );
  }
  if (read("OTEL_SDK_DISABLED")?.toLowerCase() === "true") exporter = "none";
  const interval = Number(
    read("OTEL_METRIC_EXPORT_INTERVAL") ?? defaults.metricIntervalMs ?? 15_000,
  );
  if (!Number.isFinite(interval) || interval < 1000) {
    throw new TelemetryConfigError("OTEL_METRIC_EXPORT_INTERVAL must be at least 1000 (ms)");
  }
  const namespace = extra["service.namespace"] ?? defaults.namespace;
  const environment =
    extra["deployment.environment.name"] ?? extra["deployment.environment"] ?? defaults.environment;
  const version = extra["service.version"] ?? defaults.serviceVersion;
  return {
    serviceName: read("OTEL_SERVICE_NAME") ?? defaults.serviceName,
    ...(version ? { serviceVersion: version } : {}),
    ...(namespace ? { namespace } : {}),
    ...(environment ? { environment } : {}),
    exporter,
    otlpEndpoint: (endpoint ?? "http://localhost:4318").replace(/\/+$/, ""),
    metricIntervalMs: interval,
    extraAttributes: extra,
  };
}

/**
 * The resource attributes every service reports, identical in shape across
 * platforms: `service.name`, `service.version`, `service.namespace`,
 * `deployment.environment.name` (and the older `deployment.environment`),
 * plus any extra attributes.
 */
export function telemetryResourceAttributes(settings: TelemetrySettings): Record<string, string> {
  const attrs: Record<string, string> = { ...settings.extraAttributes };
  attrs["service.name"] = settings.serviceName;
  if (settings.serviceVersion) attrs["service.version"] = settings.serviceVersion;
  if (settings.namespace) attrs["service.namespace"] = settings.namespace;
  if (settings.environment) {
    attrs["deployment.environment.name"] = settings.environment;
    attrs["deployment.environment"] = settings.environment;
  }
  return attrs;
}

/** A tracer from the global provider (a no-op until the SDK starts). */
export function getTracer(name: string, version?: string): Tracer {
  return trace.getTracer(name, version);
}

/** A meter from the global provider (a no-op until the SDK starts). */
export function getMeter(name: string, version?: string): Meter {
  return metrics.getMeter(name, version);
}

/** A counter that only goes up. */
export interface LazyCounter {
  add(value: number, attributes?: Attributes): void;
}
/** A value recorded many times (durations, sizes). */
export interface LazyHistogram {
  record(value: number, attributes?: Attributes): void;
}

interface InstrumentOptions {
  readonly description?: string;
  readonly unit?: string;
}

/**
 * Wraps an instrument so it is created on first use against the meter
 * provider that is global *then*, and again if the provider changes.
 * OpenTelemetry has no proxy for meters: an instrument made at import time,
 * before `startTelemetry`, would stay a no-op for good. Declare these at
 * module level freely.
 */
function lazy<I>(create: (meter: Meter) => I, meterName: string): () => I {
  let provider: unknown;
  let instrument: I | undefined;
  return () => {
    const current = metrics.getMeterProvider();
    if (instrument === undefined || provider !== current) {
      provider = current;
      instrument = create(current.getMeter(meterName));
    }
    return instrument;
  };
}

export function lazyCounter(
  meterName: string,
  name: string,
  options: InstrumentOptions = {},
): LazyCounter {
  const get = lazy((m) => m.createCounter(name, options), meterName);
  return { add: (value, attributes) => get().add(value, attributes) };
}

/** A counter that goes up and down (open connections, queue depth). */
export function lazyUpDownCounter(
  meterName: string,
  name: string,
  options: InstrumentOptions = {},
): LazyCounter {
  const get = lazy((m) => m.createUpDownCounter(name, options), meterName);
  return { add: (value, attributes) => get().add(value, attributes) };
}

export function lazyHistogram(
  meterName: string,
  name: string,
  options: InstrumentOptions = {},
): LazyHistogram {
  const get = lazy((m) => m.createHistogram(name, options), meterName);
  return { record: (value, attributes) => get().record(value, attributes) };
}

/**
 * Runs `fn` inside a new active span. A thrown error is recorded on the span
 * and marks it as failed, then rethrown; the span always ends.
 */
export async function withSpan<T>(
  tracer: Tracer,
  name: string,
  attributes: Attributes,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn(span);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      throw error;
    } finally {
      span.end();
    }
  });
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/**
 * Writes the active span's W3C `traceparent` (and `tracestate`) into a carrier,
 * such as Kafka message headers or HTTP headers, so the next service continues
 * the trace. Writes nothing when no span is active. No propagator needs to be
 * registered: this speaks the W3C format directly.
 */
export function injectTraceContext(
  carrier: Record<string, string>,
  ctx: Context = context.active(),
): void {
  const sc = trace.getSpanContext(ctx);
  if (!sc || !trace.isSpanContextValid(sc)) return;
  carrier.traceparent = `00-${sc.traceId}-${sc.spanId}-0${sc.traceFlags & TraceFlags.SAMPLED ? 1 : 0}`;
  const state = sc.traceState?.serialize();
  if (state) carrier.tracestate = state;
}

type CarrierValue = string | Uint8Array | readonly (string | Uint8Array)[] | undefined;

/**
 * Reads a W3C `traceparent` from a carrier (header values may be strings or
 * bytes, as Kafka clients give them) and returns a context whose remote parent
 * is that span, for starting the next span under it. Invalid or missing headers
 * give back `base` unchanged.
 */
export function extractTraceContext(
  carrier: Readonly<Record<string, CarrierValue>> | undefined,
  base: Context = context.active(),
): Context {
  const raw = carrier?.traceparent;
  const value = Array.isArray(raw) ? raw[0] : raw;
  const text =
    typeof value === "string"
      ? value
      : value
        ? Buffer.from(value as Uint8Array).toString("utf8")
        : "";
  const m = TRACEPARENT.exec(text.trim().toLowerCase());
  if (!m) return base;
  const sc = {
    traceId: m[1]!,
    spanId: m[2]!,
    traceFlags: parseInt(m[3]!, 16) & TraceFlags.SAMPLED,
    isRemote: true,
  };
  if (!trace.isSpanContextValid(sc)) return base;
  return trace.setSpanContext(base, sc);
}
