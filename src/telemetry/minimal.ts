// The logs API lives in @opentelemetry/api since 1.10 (the separate api-logs package is retired)
import {
  type Counter,
  type Histogram,
  logs,
  type Meter,
  metrics,
  SeverityNumber,
  trace,
} from "@opentelemetry/api";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { defaultResource, resourceFromAttributes } from "@opentelemetry/resources";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { ATTR_URL_QUERY, SemanticResourceAttributes } from "@opentelemetry/semantic-conventions";

let sdk: NodeSDK | null = null;

const SERVICE_NAME = process.env.OTEL_SERVICE_NAME ?? "adtell-backend";
const SERVICE_VERSION = process.env.npm_package_version ?? "1.0.0";
const ENV = process.env.NODE_ENV ?? "development";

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
 * personal data. An attribute set to undefined is dropped when the span starts.
 */
export const withoutQuery = () => ({ [ATTR_URL_QUERY]: undefined });

/**
 * Where telemetry goes is set with the standard variables: a collector
 * (`OTEL_EXPORTER_OTLP_ENDPOINT`) or explicit exporters (`OTEL_TRACES_EXPORTER=console` etc. for
 * local debugging), which the SDK reads itself. With none of them nothing starts: console
 * exporters on a host such as Render only flood its logs with every span and a metrics dump
 * every few seconds.
 */
const EXPORTER_SETTINGS = ["OTEL_TRACES_EXPORTER", "OTEL_METRICS_EXPORTER", "OTEL_LOGS_EXPORTER"];
const NO_EXPORTER = "none";

export function exportConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if ((env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "").trim() !== "") return true;
  // "none" switches a signal off; it does not ask for an export
  return EXPORTER_SETTINGS.some((name) => {
    const value = (env[name] ?? "").trim().toLowerCase();
    return value !== "" && value !== NO_EXPORTER;
  });
}

export function initializeTelemetry(): void {
  // Standard OpenTelemetry switch; tests set it so exporters and timers do not keep the process alive
  if (process.env.OTEL_SDK_DISABLED === "true" || !exportConfigured()) return;
  if (sdk) return;

  const resource = defaultResource().merge(
    resourceFromAttributes({
      [SemanticResourceAttributes.SERVICE_NAME]: SERVICE_NAME,
      [SemanticResourceAttributes.SERVICE_VERSION]: SERVICE_VERSION,
      [SemanticResourceAttributes.DEPLOYMENT_ENVIRONMENT]: ENV,
    }),
  );

  const instrumentations = [
    getNodeAutoInstrumentations({
      // A span per file read or write is noise, not insight, for this service
      "@opentelemetry/instrumentation-fs": { enabled: false },
      // No fastify entry: the package dropped it (deprecated upstream); plugins/otel.plugin.ts
      // already opens one span per request with the route
      "@opentelemetry/instrumentation-http": { enabled: true, startIncomingSpanHook: withoutQuery },
      "@opentelemetry/instrumentation-mongodb": { enabled: true },
      "@opentelemetry/instrumentation-pino": { enabled: true },
    }),
  ];

  // Exporters, metric reader and log processor come from the OTEL_* variables
  sdk = new NodeSDK({ resource, instrumentations });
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

export function createCustomTrace(
  name: string,
  attributes?: Record<string, string | number | boolean>,
) {
  const tracer = trace.getTracer(SERVICE_NAME, SERVICE_VERSION);
  const span = tracer.startSpan(name);
  if (attributes) span.setAttributes(attributes);
  return span;
}

export function logWithContext(
  level: "info" | "warn" | "error",
  message: string,
  attributes?: Record<string, unknown>,
) {
  const map: Record<string, SeverityNumber> = {
    info: SeverityNumber.INFO,
    warn: SeverityNumber.WARN,
    error: SeverityNumber.ERROR,
  };
  logger.emit({
    severityNumber: map[level] ?? SeverityNumber.INFO,
    body: message,
    attributes: { service: SERVICE_NAME, ts: new Date().toISOString(), ...attributes },
  });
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

// No signal handlers here: src/index.ts owns shutdown and calls shutdownTelemetry() before
// app.close(), so each runs once

initializeTelemetry();
