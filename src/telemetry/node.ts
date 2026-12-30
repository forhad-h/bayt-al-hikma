/**
 * Starts the OpenTelemetry SDK in a Node service: a tracer provider with a
 * batch span processor and a meter provider with a periodic reader, both
 * exporting OTLP/HTTP to the Collector (or to stdout, or nowhere), and an
 * AsyncLocalStorage context manager so spans nest across `await`.
 *
 * No automatic instrumentation (module patching): it does not survive
 * bundling, which the platforms use for their images. Instrument the code
 * paths that matter with `withSpan` and meters from `bayt-al-hikma/telemetry`.
 *
 * The SDK packages are optional peer dependencies of bayt-al-hikma: a
 * platform that imports this entry point installs them itself
 * (`@opentelemetry/sdk-trace`, `sdk-metrics`, `resources`,
 * `context-async-hooks`, `exporter-trace-otlp-http`,
 * `exporter-metrics-otlp-http`).
 */
import { context, diag, metrics, trace, DiagLogLevel } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  ConsoleMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type IMetricReader,
} from "@opentelemetry/sdk-metrics";
import {
  BatchSpanProcessor,
  ConsoleSpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";

import { telemetryResourceAttributes, type TelemetrySettings } from "./index.js";

export interface StartTelemetryOptions {
  /** Tests: export spans here (synchronously) instead of the configured exporter. */
  readonly spanExporter?: SpanExporter;
  /** Tests: read metrics with this reader instead of the configured exporter. */
  readonly metricReader?: IMetricReader;
}

export interface RunningTelemetry {
  readonly settings: TelemetrySettings;
  readonly tracerProvider: TracerProvider;
  readonly meterProvider: MeterProvider;
  /** Exports what is buffered. */
  forceFlush(): Promise<void>;
  /** Flushes and stops; call on SIGTERM before exiting. */
  shutdown(): Promise<void>;
}

/** Registers global tracer and meter providers. Call once, first thing in `main`. */
export function startTelemetry(
  settings: TelemetrySettings,
  options: StartTelemetryOptions = {},
): RunningTelemetry {
  const resource = resourceFromAttributes(telemetryResourceAttributes(settings));
  diag.setLogger(
    {
      error: (msg) => process.stderr.write(`otel: ${msg}\n`),
      warn: () => {},
      info: () => {},
      debug: () => {},
      verbose: () => {},
    },
    DiagLogLevel.ERROR,
  );

  const spanProcessors: SpanProcessor[] = [];
  if (options.spanExporter) {
    spanProcessors.push(new SimpleSpanProcessor({ exporter: options.spanExporter }));
  } else if (settings.exporter === "otlp") {
    spanProcessors.push(
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({ url: `${settings.otlpEndpoint}/v1/traces` }),
      }),
    );
  } else if (settings.exporter === "console") {
    spanProcessors.push(new SimpleSpanProcessor({ exporter: new ConsoleSpanExporter() }));
  }

  const readers: IMetricReader[] = [];
  if (options.metricReader) {
    readers.push(options.metricReader);
  } else if (settings.exporter !== "none") {
    readers.push(
      new PeriodicExportingMetricReader({
        exporter:
          settings.exporter === "otlp"
            ? new OTLPMetricExporter({ url: `${settings.otlpEndpoint}/v1/metrics` })
            : new ConsoleMetricExporter(),
        exportIntervalMillis: settings.metricIntervalMs,
      }),
    );
  }

  const tracerProvider = new TracerProvider({ resource, spanProcessors });
  const meterProvider = new MeterProvider({ resource, readers });
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(tracerProvider);
  metrics.setGlobalMeterProvider(meterProvider);

  return {
    settings,
    tracerProvider,
    meterProvider,
    async forceFlush() {
      await Promise.all([tracerProvider.forceFlush(), meterProvider.forceFlush()]);
    },
    async shutdown() {
      await Promise.allSettled([tracerProvider.shutdown(), meterProvider.shutdown()]);
      trace.disable();
      metrics.disable();
      context.disable();
    },
  };
}

export {
  OtlpLogStream,
  severityOf,
  toLogRecord,
  type OtlpLogStats,
  type OtlpLogStreamOptions,
} from "./logs.js";
