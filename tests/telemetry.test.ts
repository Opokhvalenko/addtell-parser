import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { ATTR_URL_QUERY } from "@opentelemetry/semantic-conventions";
import {
  MAX_USER_AGENT_LENGTH,
  methodLabel,
  pathOf,
  userAgentOf,
} from "../src/telemetry/labels.js";
import {
  exportConfigured,
  recordRequest,
  startMetrics,
  withoutQuery,
} from "../src/telemetry/minimal.js";

describe("OpenTelemetry export switch", () => {
  test("nothing is exported on a host without OTEL settings", () => {
    assert.equal(exportConfigured({}), false);
  });

  test("a collector endpoint or an explicit exporter turns the export on", () => {
    assert.equal(
      exportConfigured({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.example:4318" }),
      true,
    );
    assert.equal(exportConfigured({ OTEL_TRACES_EXPORTER: "console" }), true);
  });

  test('"none" and blank values switch signals off rather than asking for an export', () => {
    assert.equal(
      exportConfigured({
        OTEL_TRACES_EXPORTER: "none",
        OTEL_METRICS_EXPORTER: " NONE ",
        OTEL_LOGS_EXPORTER: "  ",
        OTEL_EXPORTER_OTLP_ENDPOINT: "",
      }),
      false,
    );
  });
});

class ManualReader extends MetricReader {
  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {}
}

/** The value of one data point of `name` whose attributes include `match`. */
async function pointValue(
  reader: ManualReader,
  name: string,
  match: Record<string, string>,
): Promise<unknown> {
  const { resourceMetrics } = await reader.collect();
  const metric = resourceMetrics.scopeMetrics
    .flatMap((scope) => scope.metrics)
    .find((m) => m.descriptor.name === name);
  const point = metric?.dataPoints.find((p) =>
    Object.entries(match).every(([key, value]) => p.attributes[key] === value),
  );
  return point?.value;
}

const memory = (bytes: number): NodeJS.MemoryUsage => ({
  rss: bytes,
  heapTotal: bytes,
  heapUsed: bytes,
  external: bytes,
  arrayBuffers: bytes,
});

describe("OpenTelemetry metrics", () => {
  test("the memory gauge reports the latest sample, not a running sum", async () => {
    const reader = new ManualReader();
    const provider = new MeterProvider({ readers: [reader] });
    const samples = [memory(100), memory(70)];
    let sample = 0;
    startMetrics(provider.getMeter("test"), () => samples[Math.min(sample++, 1)] ?? memory(0));
    try {
      assert.equal(await pointValue(reader, "memory_usage_bytes", { type: "rss" }), 100);
      assert.equal(await pointValue(reader, "memory_usage_bytes", { type: "rss" }), 70);
      assert.equal(await pointValue(reader, "memory_usage_bytes", { type: "heap_used" }), 70);
    } finally {
      await provider.shutdown();
    }
  });

  test("request metrics reach the meter they were started with", async () => {
    const reader = new ManualReader();
    const provider = new MeterProvider({ readers: [reader] });
    startMetrics(provider.getMeter("test"));
    try {
      recordRequest("GET", "/api/x", 200, 12);
      assert.equal(
        await pointValue(reader, "http_requests_total", { method: "GET", path: "/api/x" }),
        1,
      );
    } finally {
      await provider.shutdown();
    }
  });
});

describe("telemetry labels", () => {
  test("the path drops the query string", () => {
    assert.equal(pathOf("/nope?secret=s3cr3t&x=1"), "/nope");
    assert.equal(pathOf("/plain"), "/plain");
    assert.equal(pathOf("/?a"), "/");
  });

  test("a method outside the standard set is one label", () => {
    assert.equal(methodLabel("GET"), "GET");
    assert.equal(methodLabel("PROPFIND"), "OTHER");
    assert.equal(methodLabel("x".repeat(500)), "OTHER");
  });

  test("the user agent is cut to a fixed length", () => {
    assert.equal(userAgentOf("a".repeat(5000)).length, MAX_USER_AGENT_LENGTH);
    assert.equal(userAgentOf(undefined), "unknown");
  });

  test("the HTTP server span does not record the query string", () => {
    assert.deepEqual(Object.entries(withoutQuery()), [[ATTR_URL_QUERY, undefined]]);
  });
});
