import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { ATTR_URL_QUERY } from "@opentelemetry/semantic-conventions";
import { methodLabel, pathOf } from "../src/telemetry/labels.js";
import {
  exportConfigured,
  METRIC_VIEWS,
  recordRequest,
  startMetrics,
  untracedRequest,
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

  test("a per-signal collector endpoint alone turns the export on", () => {
    for (const name of [
      "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
      "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
      "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
    ]) {
      assert.equal(exportConfigured({ [name]: "https://otel.example/v1/x" }), true, name);
    }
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
  test("only method, route, status and our own labels leave as metric attributes", async () => {
    const reader = new ManualReader();
    const provider = new MeterProvider({ views: METRIC_VIEWS, readers: [reader] });
    // The shape of the http instrumentation's server and client duration histograms
    provider.getMeter("view-test").createHistogram("http.client.request.duration").record(0.2, {
      "http.request.method": "GET",
      "http.response.status_code": 200,
      "server.address": "blog.example.org",
      "server.port": 8443,
      "url.scheme": "https",
      "network.peer.address": "203.0.113.7",
    });
    const { resourceMetrics } = await reader.collect();
    // Map each metric's points first: the point types differ per metric kind
    const attributes = resourceMetrics.scopeMetrics.flatMap((scope) =>
      scope.metrics.flatMap((m) => m.dataPoints.map((p) => p.attributes)),
    );
    assert.deepEqual(attributes, [
      { "http.request.method": "GET", "http.response.status_code": 200 },
    ]);
    await provider.shutdown();
  });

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

  test("the HTTP server span does not record the query string", () => {
    assert.deepEqual(Object.entries(withoutQuery()), [[ATTR_URL_QUERY, undefined]]);
  });

  test("health checks and the metrics scrape get no span, with or without a query", () => {
    const paths = ["/health", "/health/db", "/api/health", "/metrics"];
    for (const url of [...paths, "/health?x=1", "/health/db?x=1", "/api/health?"]) {
      assert.equal(untracedRequest({ url }), true, url);
    }
  });

  test("every other request is traced, including look-alike paths", () => {
    for (const url of ["/api/feed", "/healthz", "/api/health/db", "/health/", "/", "", undefined]) {
      assert.equal(untracedRequest({ url }), false, String(url));
    }
  });
});
