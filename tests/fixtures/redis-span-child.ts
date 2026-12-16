/**
 * Run by tests/redis-telemetry.test.ts in a child process (the SDK's global providers cannot be
 * reset inside the test runner). Starts telemetry the way src/index.ts does, builds the app on
 * Tinybird (stubbed fetch) with the Redis cache, serves one real HTTP request to
 * `/api/analytics/summary`, and prints the exported spans as JSON (the console exporter's
 * objects, captured before they are printed, so the test does not parse its format).
 */
import "../../src/telemetry/start.js";
import { createRequire } from "node:module";
import { REDIS_TEST_URL } from "../redis-test-url.js";

type ExportedSpan = {
  name: string;
  id: string;
  traceId: string;
  kind: number;
  parentSpanContext?: { spanId: string };
  attributes: Record<string, unknown>;
  status: { code: number; message?: string };
  events: Array<{ name: string }>;
};

const exported: ExportedSpan[] = [];
// The console span exporter hands each finished span to console.dir
console.dir = (item: unknown) => {
  exported.push(item as ExportedSpan);
};

// Patched on require, like Fastify's own (see telemetry-child.ts)
const http = createRequire(import.meta.url)("node:http") as typeof import("node:http");
const { shutdownTelemetry } = await import("../../src/telemetry/minimal.js");
const { createTestAppWithEnv, closeTestApp } = await import("../setup.js");

globalThis.fetch = async () => new Response("", { status: 200 });
const app = await createTestAppWithEnv({
  ANALYTICS_STORE: "tinybird",
  TINYBIRD_API_URL: "https://api.tinybird.test",
  TINYBIRD_SQL_URL: "https://clickhouse.tinybird.test",
  TINYBIRD_APPEND_TOKEN: "test-append-token",
  TINYBIRD_READ_TOKEN: "test-read-token",
  ANALYTICS_GLOBAL_EVENTS_PER_MINUTE: "200",
  REDIS_URL: process.env.CHILD_REDIS_URL || REDIS_TEST_URL,
});
await app.listen({ port: 0, host: "127.0.0.1" });
const address = app.server.address();
const port = typeof address === "object" && address ? address.port : 0;
const status = await new Promise<number>((resolve, reject) => {
  http
    .get(`http://127.0.0.1:${port}/api/analytics/summary`, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    })
    .on("error", reject);
});
await closeTestApp(app);
await shutdownTelemetry();

const spans = exported.map((span) => ({
  name: span.name,
  id: span.id,
  traceId: span.traceId,
  kind: span.kind,
  parentId: span.parentSpanContext?.spanId ?? null,
  attributes: span.attributes,
  status: span.status,
  events: span.events.map((event) => event.name),
}));
process.stdout.write(`\nSTATUS=${status}\nSPANS=${JSON.stringify(spans)}\n`);
