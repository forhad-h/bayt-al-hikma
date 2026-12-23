import { describe, expect, it } from "vitest";

import {
  InMemoryMetricExporter,
  AggregationTemporality,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";

import {
  getMeter,
  getTracer,
  parseResourceAttributes,
  telemetryResourceAttributes,
  telemetrySettingsFromEnv,
  TelemetryConfigError,
  withSpan,
} from "./index.js";
import { startTelemetry } from "./node.js";

describe("telemetrySettingsFromEnv", () => {
  it("exports nothing without an endpoint, OTLP with one", () => {
    expect(telemetrySettingsFromEnv({}, { serviceName: "svc" }).exporter).toBe("none");
    const s = telemetrySettingsFromEnv(
      {
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318/",
        OTEL_RESOURCE_ATTRIBUTES: "service.namespace=idrisi,deployment.environment=development",
      },
      { serviceName: "idrisi-api", serviceVersion: "1.2.3" },
    );
    expect(s).toMatchObject({
      serviceName: "idrisi-api",
      exporter: "otlp",
      otlpEndpoint: "http://collector:4318",
      namespace: "idrisi",
      environment: "development",
      serviceVersion: "1.2.3",
    });
  });

  it("honours OTEL_SERVICE_NAME, OTEL_SDK_DISABLED and rejects unknown exporters", () => {
    expect(
      telemetrySettingsFromEnv({ OTEL_SERVICE_NAME: "x" }, { serviceName: "svc" }).serviceName,
    ).toBe("x");
    expect(
      telemetrySettingsFromEnv(
        { OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318", OTEL_SDK_DISABLED: "true" },
        { serviceName: "svc" },
      ).exporter,
    ).toBe("none");
    expect(() =>
      telemetrySettingsFromEnv({ OTEL_TRACES_EXPORTER: "jaeger" }, { serviceName: "svc" }),
    ).toThrow(TelemetryConfigError);
  });
});

describe("resource attributes", () => {
  it("parses OTEL_RESOURCE_ATTRIBUTES and builds the same keys for every service", () => {
    expect(parseResourceAttributes("a=1, b=hello%20world,bad,=x")).toEqual({
      a: "1",
      b: "hello world",
    });
    const attrs = telemetryResourceAttributes(
      telemetrySettingsFromEnv(
        {
          OTEL_RESOURCE_ATTRIBUTES:
            "service.namespace=idrisi,deployment.environment=production,team=geo",
        },
        { serviceName: "idrisi-worker", serviceVersion: "0.0.0" },
      ),
    );
    expect(attrs).toEqual({
      "service.name": "idrisi-worker",
      "service.version": "0.0.0",
      "service.namespace": "idrisi",
      "deployment.environment.name": "production",
      "deployment.environment": "production",
      team: "geo",
    });
  });
});

describe("startTelemetry + withSpan", () => {
  it("records nested spans with the resource, failures and metrics", async () => {
    const spans = new InMemorySpanExporter();
    const metricsOut = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({
      exporter: metricsOut,
      exportIntervalMillis: 60_000,
    });
    const running = startTelemetry(
      telemetrySettingsFromEnv({}, { serviceName: "test-svc", namespace: "idrisi" }),
      { spanExporter: spans, metricReader: reader },
    );
    try {
      const tracer = getTracer("test");
      const counter = getMeter("test").createCounter("records_ingested_total");
      await withSpan(tracer, "outer", { k: 1 }, async () => {
        await withSpan(tracer, "inner", {}, async () => {
          counter.add(3, { source: "x" });
        });
      });
      await expect(
        withSpan(tracer, "fails", {}, async () => {
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      await running.forceFlush();

      const finished = spans.getFinishedSpans();
      expect(finished.map((s) => s.name)).toEqual(["inner", "outer", "fails"]);
      const [inner, outer, failed] = finished;
      expect(inner?.parentSpanContext?.spanId).toBe(outer?.spanContext().spanId);
      expect(outer?.attributes).toMatchObject({ k: 1 });
      expect(failed?.status).toMatchObject({ code: 2, message: "boom" });
      expect(outer?.resource.attributes).toMatchObject({
        "service.name": "test-svc",
        "service.namespace": "idrisi",
      });
      const exported = metricsOut.getMetrics();
      const metric = exported.at(-1)?.scopeMetrics[0]?.metrics[0];
      expect(metric?.descriptor.name).toBe("records_ingested_total");
      expect(metric?.dataPoints[0]?.value).toBe(3);
    } finally {
      await running.shutdown();
    }
  });
});
