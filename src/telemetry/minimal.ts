// The logs API lives in @opentelemetry/api since 1.10 (the separate api-logs package is retired)
import {
  type Counter,
  type Histogram,
  logs,
  type Meter,
  metrics,
  SeverityNumber,
} from "@opentelemetry/api";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import {
  defaultResource,
  resourceAttributesEnvDetector,
  resourceFromAttributes,
  serviceInstanceIdDetector,
  serviceNameEnvDetector,
} from "@opentelemetry/resources";
import { createAllowListAttributesProcessor } from "@opentelemetry/sdk-metrics";
import { NodeSDK } from "@opentelemetry/sdk-node";
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
  ATTR_URL_QUERY,
} from "@opentelemetry/semantic-conventions";
import { PrismaInstrumentation } from "@prisma/instrumentation";
import { deployedVersion } from "../config/version.js";
import { fsCreateHook, fsEndHook } from "./fs-filter.js";
import { pathOf } from "./labels.js";
import { logProcessorsFromEnv, spanProcessorsFromEnv } from "./pipeline.js";

let sdk: NodeSDK | null = null;

// A blank value is unset, like the other OTEL_* settings
const SERVICE_NAME = process.env.OTEL_SERVICE_NAME || "adtell-api";
// Telemetry starts before the config is read: the same short SHA as `/health`, from the raw env
const SERVICE_VERSION = deployedVersion({ RENDER_GIT_COMMIT: process.env.RENDER_GIT_COMMIT });
const ENV = process.env.NODE_ENV ?? "development";
/** Stable semconv key; the constant is only in the incubating entry point. */
const ATTR_DEPLOYMENT_ENVIRONMENT_NAME = "deployment.environment.name";

// Logs and traces go through proxies that pick up the SDK once it starts; metrics do not:
// instruments created before `sdk.start()` stay no-ops for good, so they are made in startMetrics
const logger = logs.getLogger(SERVICE_NAME, SERVICE_VERSION);

let instruments: { requests: Counter; requestDuration: Histogram } | undefined;

/** Creates the instruments on `meter`. Called once the SDK has started (tests pass their own). */
export function startMetrics(
  meter: Meter,
  readMemory: () => NodeJS.MemoryUsage = () => process.memoryUsage(),
): void {
  instruments = {
    requests: meter.createCounter("http_requests_total", {
      description: "Total number of HTTP requests",
    }),
    requestDuration: meter.createHistogram("http_request_duration_ms", {
      description: "Duration of HTTP requests in milliseconds",
      unit: "ms",
    }),
  };
  // A gauge is read when the metrics are collected: the current value, not a sum of samples
  meter
    .createObservableGauge("memory_usage_bytes", { description: "Memory usage", unit: "By" })
    .addCallback((result) => {
      const m = readMemory();
      result.observe(m.heapUsed, { type: "heap_used" });
      result.observe(m.heapTotal, { type: "heap_total" });
      result.observe(m.rss, { type: "rss" });
      result.observe(m.external, { type: "external" });
    });
}

/**
 * Leaves the query string out of the HTTP server span (`url.query`): queries may carry tokens or
 * personal data. An attribute set to undefined is dropped when the span starts. The exporter's
 * sanitizer drops `url.*` again; this keeps the query out of the span in memory as well.
 */
export const withoutQuery = () => ({ [ATTR_URL_QUERY]: undefined });

/**
 * Requests that get no span: the platform's health checks (Render every few seconds, Docker's
 * HEALTHCHECK) and the Prometheus scrape. Matched on the path, so a query does not get through.
 */
const UNTRACED_PATHS = new Set(["/health", "/health/db", "/api/health", "/metrics"]);
export const untracedRequest = (req: { url?: string | undefined }): boolean =>
  UNTRACED_PATHS.has(pathOf(req.url ?? ""));

/**
 * Where telemetry goes is set with the standard variables: a collector
 * (`OTEL_EXPORTER_OTLP_ENDPOINT`) or explicit exporters (`OTEL_TRACES_EXPORTER=console` etc. for
 * local debugging), which the SDK reads itself. With none of them nothing starts: console
 * exporters on a host such as Render only flood its logs with every span and a metrics dump
 * every few seconds.
 */
const EXPORTER_SETTINGS = ["OTEL_TRACES_EXPORTER", "OTEL_METRICS_EXPORTER", "OTEL_LOGS_EXPORTER"];
const NO_EXPORTER = "none";

/** The shared collector endpoint and the per-signal ones: any of them asks for an export. */
const ENDPOINT_SETTINGS = [
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
  "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
  "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
];

export function exportConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if (ENDPOINT_SETTINGS.some((name) => (env[name] ?? "").trim() !== "")) return true;
  // "none" switches a signal off; it does not ask for an export
  return EXPORTER_SETTINGS.some((name) => {
    const value = (env[name] ?? "").trim().toLowerCase();
    return value !== "" && value !== NO_EXPORTER;
  });
}

/**
 * Metric attributes that may leave: method, route, status and our own labels. The http
 * instrumentation's duration histograms also carry the server's address and port (the caller's
 * Host header, or the host of a user's feed): each value a new series, and personal data.
 */
const METRIC_ATTRIBUTES = [
  "http.request.method",
  "http.response.status_code",
  "http.route",
  "error.type",
  // recordRequest and the memory gauge (startMetrics)
  "method",
  "path",
  "status_code",
  "type",
];
export const METRIC_VIEWS = [
  {
    instrumentName: "*",
    attributesProcessors: [createAllowListAttributesProcessor(METRIC_ATTRIBUTES)],
  },
];

/**
 * The statement recorded on a Redis span: the command name only («get», «set»). The default
 * records the arguments too (the key, and for SET the cached value); the exporter's sanitizer
 * drops `db.query.text` anyway, and this keeps them out of the span in memory as well.
 */
export const redisStatement = (commandName: string): string => commandName;

/**
 * Static files only (telemetry/fs-filter.ts): a span per file opened in a request, labelled
 * `adtell.fs.area`, never with its path. Existence checks, unlabelled calls (module reads,
 * node_modules) are dropped at export (FsSpanFilter in sanitize.ts); calls outside a request
 * make no span. Only calls through the fs module object are seen: ESM named imports
 * (`import { readFile } from "node:fs"`) are not patched.
 */
export const FS_INSTRUMENTATION = {
  enabled: true,
  requireParentSpan: true,
  createHook: fsCreateHook,
  endHook: fsEndHook,
} as const;

export function initializeTelemetry(): void {
  // Standard OpenTelemetry switch; tests set it so exporters and timers do not keep the process alive
  if (process.env.OTEL_SDK_DISABLED === "true" || !exportConfigured()) return;
  if (sdk) return;

  const resource = defaultResource().merge(
    resourceFromAttributes({
      [ATTR_SERVICE_NAME]: SERVICE_NAME,
      [ATTR_SERVICE_VERSION]: SERVICE_VERSION,
      [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]: ENV,
    }),
  );

  // The SDK's default detectors also send the host name, OS, process owner, command line and
  // executable path. Only a random instance id and the standard OTEL_* variables are kept; an
  // explicit list also means OTEL_NODE_RESOURCE_DETECTORS cannot switch the others back on
  const resourceDetectors = [
    serviceInstanceIdDetector,
    resourceAttributesEnvDetector,
    serviceNameEnvDetector,
  ];

  const instrumentations = [
    getNodeAutoInstrumentations({
      "@opentelemetry/instrumentation-fs": FS_INSTRUMENTATION,
      // No fastify entry: the package dropped it (deprecated upstream); plugins/otel.plugin.ts
      // names the http server span after the route
      "@opentelemetry/instrumentation-http": {
        enabled: true,
        startIncomingSpanHook: withoutQuery,
        ignoreIncomingRequestHook: untracedRequest,
      },
      // A socket and a DNS span per outgoing call, with local and peer addresses: noise
      "@opentelemetry/instrumentation-net": { enabled: false },
      "@opentelemetry/instrumentation-dns": { enabled: false },
      // The app reaches MongoDB through Prisma's engine, never through the driver
      "@opentelemetry/instrumentation-mongodb": { enabled: false },
      "@opentelemetry/instrumentation-pino": { enabled: true },
      // The analytics cache (plugins/redis.plugin.ts): a CLIENT span per command, only inside a
      // request (requireParentSpan stays at its default, true: no spans for connect or AUTH)
      "@opentelemetry/instrumentation-ioredis": {
        enabled: true,
        dbStatementSerializer: redisStatement,
      },
    }),
    // Prisma queries as child spans of the request (tracing is GA since Prisma 6.1)
    new PrismaInstrumentation(),
  ];

  // Spans and logs pass the sanitizer (pipeline.ts); the metric reader comes from OTEL_* itself
  sdk = new NodeSDK({
    resource,
    resourceDetectors,
    views: METRIC_VIEWS,
    instrumentations,
    spanProcessors: spanProcessorsFromEnv(),
    logRecordProcessors: logProcessorsFromEnv(),
  });
  sdk.start();

  logger.emit({
    severityNumber: SeverityNumber.INFO,
    body: "OpenTelemetry initialized",
    attributes: { service: SERVICE_NAME, version: SERVICE_VERSION, env: ENV },
  });

  startMetrics(metrics.getMeter(SERVICE_NAME, SERVICE_VERSION));
}

export function recordRequest(
  method: string,
  path: string,
  statusCode: number,
  durationMs: number,
) {
  const attributes = { method, path, status_code: String(statusCode) };
  instruments?.requests.add(1, attributes);
  instruments?.requestDuration.record(durationMs, attributes);
}

export async function shutdownTelemetry(): Promise<void> {
  if (!sdk) return;
  try {
    logger.emit({
      severityNumber: SeverityNumber.INFO,
      body: "Shutting down OpenTelemetry SDK",
      attributes: { service: SERVICE_NAME, ts: new Date().toISOString() },
    });
    await sdk.shutdown();
  } finally {
    sdk = null;
  }
}

// No signal handlers here: src/index.ts owns shutdown (server first, then telemetry), and
// src/telemetry/start.ts owns the start, so each runs once
