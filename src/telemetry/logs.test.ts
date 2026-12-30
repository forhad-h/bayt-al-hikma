import { describe, expect, it, vi } from "vitest";
import { OtlpLogStream, severityOf, toLogRecord } from "./logs.js";
import type { TelemetrySettings } from "./index.js";

const settings: TelemetrySettings = {
  serviceName: "majid-mqtt-bridge",
  namespace: "majid",
  exporter: "otlp",
  otlpEndpoint: "http://collector:4318/",
  metricIntervalMs: 15000,
  extraAttributes: {},
};

describe("OTLP log records from pino lines", () => {
  it("maps level, time, message, trace and the other fields", () => {
    const rec = toLogRecord(
      JSON.stringify({
        level: 50,
        time: 1798605436861,
        msg: "kafka send failed",
        err: "down",
        messages: 3,
        ratio: 0.5,
        ctx: { a: 1 },
        trace_id: "a".repeat(32),
        span_id: "b".repeat(16),
        pid: 1,
      }),
      () => 1798605437000,
    )!;
    expect(rec).toMatchObject({
      timeUnixNano: "1798605436861000000",
      observedTimeUnixNano: "1798605437000000000",
      severityNumber: 17,
      severityText: "ERROR",
      body: { stringValue: "kafka send failed" },
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
    });
    expect(rec.attributes).toEqual([
      { key: "err", value: { stringValue: "down" } },
      { key: "messages", value: { intValue: "3" } },
      { key: "ratio", value: { doubleValue: 0.5 } },
      { key: "ctx", value: { stringValue: '{"a":1}' } },
      { key: "pid", value: { intValue: "1" } },
    ]);
    expect(toLogRecord("not json")).toBeNull();
    expect(severityOf(30)).toEqual({ number: 9, text: "INFO" });
    expect(severityOf("warning")).toEqual({ number: 13, text: "WARN" });
    expect(severityOf(60).text).toBe("FATAL");
  });
});

describe("OtlpLogStream", () => {
  it("batches lines, splits chunks at newlines and posts OTLP JSON with the service's resource", async () => {
    const bodies: { url: string; body: any }[] = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      bodies.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(null, { status: 200 });
    });
    const s = new OtlpLogStream(settings, {
      maxBatch: 2,
      flushMs: 10_000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    s.write('{"level":30,"msg":"one"}\n{"level":40,"ms');
    s.write('g":"two"}\n{"level":50,"msg":"three"}\n');
    await s.flush();
    expect(bodies.map((b) => b.url)).toEqual([
      "http://collector:4318/v1/logs",
      "http://collector:4318/v1/logs",
    ]);
    const records = bodies.flatMap((b) => b.body.resourceLogs[0].scopeLogs[0].logRecords);
    expect(records.map((r: any) => [r.severityText, r.body.stringValue])).toEqual([
      ["INFO", "one"],
      ["WARN", "two"],
      ["ERROR", "three"],
    ]);
    expect(bodies[0]!.body.resourceLogs[0].resource.attributes).toContainEqual({
      key: "service.name",
      value: { stringValue: "majid-mqtt-bridge" },
    });
    expect(s.stats).toEqual({ sent: 3, dropped: 0, failedSends: 0 });
  });

  it("drops a batch after one retry and keeps going", async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValue(new Response(null, { status: 200 }));
    const s = new OtlpLogStream(settings, { fetchImpl: fetchImpl as unknown as typeof fetch });
    s.write('{"level":30,"msg":"lost"}\n');
    await s.flush();
    s.write('{"level":30,"msg":"kept"}\n');
    await s.flush();
    expect(s.stats).toEqual({ sent: 1, dropped: 1, failedSends: 1 });
  });

  it("drops lines beyond the queue limit instead of growing", async () => {
    const s = new OtlpLogStream(settings, {
      maxQueue: 2,
      maxBatch: 100,
      fetchImpl: vi.fn(async () => new Response(null)) as unknown as typeof fetch,
    });
    s.write('{"msg":"a"}\n{"msg":"b"}\n{"msg":"c"}\n');
    expect(s.stats.dropped).toBe(1);
    await s.flush();
    expect(s.stats.sent).toBe(2);
  });
});
