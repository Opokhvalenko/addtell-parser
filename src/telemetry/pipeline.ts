import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-proto";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import {
  BatchLogRecordProcessor,
  ConsoleLogRecordExporter,
  type LogRecordExporter,
  type LogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import {
  BatchSpanProcessor,
  ConsoleSpanExporter,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import {
  FsSpanFilter,
  PrismaRootTraceFilter,
  SanitizingLogRecordExporter,
  SanitizingSpanExporter,
} from "./sanitize.js";

/*
 * NodeSDK builds exporters from OTEL_*_EXPORTER only when no processors are passed. The
 * sanitizer must sit in front of every exporter, so the same variables are read here.
 * Supported: `otlp`, `console`, `none`. The OTLP exporters here always speak http/protobuf
 * (Grafana Cloud's gateway takes it); OTEL_EXPORTER_OTLP_PROTOCOL does not change them. They
 * read endpoint, headers and timeout from OTEL_EXPORTER_OTLP_* (or the per-signal variables).
 */

type ExporterKind = "otlp" | "console";
const KINDS: readonly string[] = ["otlp", "console"];
const NONE = "none";

/**
 * Exporter kinds of one signal. Unset: `otlp` when a collector endpoint is set, else nothing
 * (the SDK default would send to localhost:4318 and fail quietly).
 */
export function exporterKinds(
  variable: string | undefined,
  endpoint: string | undefined,
): ExporterKind[] {
  const listed = (variable ?? "")
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter((v) => v !== "");
  if (listed.length === 0) return (endpoint ?? "").trim() !== "" ? ["otlp"] : [];
  if (listed.includes(NONE)) return [];
  const kinds = listed.filter((v): v is ExporterKind => KINDS.includes(v));
  for (const unknown of listed.filter((v) => !KINDS.includes(v))) {
    // Not diag: without a diag logger (the default) its warnings go nowhere
    process.stderr.write(
      `telemetry: exporter "${unknown}" is not supported here; use otlp or console\n`,
    );
  }
  return [...new Set(kinds)];
}

/** A signal's own endpoint, else the shared one: the OTLP exporter reads them in this order. */
const endpointOf = (signal: string | undefined, env: NodeJS.ProcessEnv): string | undefined =>
  (signal ?? "").trim() !== "" ? signal : env.OTEL_EXPORTER_OTLP_ENDPOINT;

export function spanProcessorsFromEnv(env: NodeJS.ProcessEnv = process.env): SpanProcessor[] {
  const endpoint = endpointOf(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, env);
  return exporterKinds(env.OTEL_TRACES_EXPORTER, endpoint).map((kind) => {
    const exporter: SpanExporter =
      kind === "otlp" ? new OTLPTraceExporter() : new ConsoleSpanExporter();
    return new FsSpanFilter(
      new PrismaRootTraceFilter(
        new BatchSpanProcessor({ exporter: new SanitizingSpanExporter(exporter) }),
      ),
    );
  });
}

export function logProcessorsFromEnv(env: NodeJS.ProcessEnv = process.env): LogRecordProcessor[] {
  const endpoint = endpointOf(env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, env);
  return exporterKinds(env.OTEL_LOGS_EXPORTER, endpoint).map((kind) => {
    const exporter: LogRecordExporter =
      kind === "otlp" ? new OTLPLogExporter() : new ConsoleLogRecordExporter();
    return new BatchLogRecordProcessor({ exporter: new SanitizingLogRecordExporter(exporter) });
  });
}
