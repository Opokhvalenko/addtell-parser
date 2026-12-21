/**
 * Run by tests/telemetry-fs.test.ts in a child process (the SDK's global providers cannot be
 * reset inside the test runner). Starts telemetry the way src/index.ts does, builds the real
 * app, and serves one HTTP request per scenario: static files (plain, range, 304, HEAD, missing,
 * directory, traversal) and the SSR form. The spans each scenario exported are written as JSON
 * to the file named by FS_CHILD_OUT (a file, not stdout: see feedback on macOS pipes), together
 * with what start-up exported before the first request.
 */
import "../../src/telemetry/start.js";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { trace } from "@opentelemetry/api";

type ExportedSpan = {
  name: string;
  id: string;
  traceId: string;
  kind: number;
  parentSpanContext?: { spanId: string };
  instrumentationScope?: { name: string };
  attributes: Record<string, unknown>;
  status: { code: number; message?: string };
  events: Array<{ name: string; attributes?: Record<string, unknown> }>;
};

const SPAN_KIND_SERVER = 1;
/** How long to wait for the request's server span to reach the exporter (5 s). */
const FLUSH_ATTEMPTS = 250;
const FLUSH_PAUSE_MS = 20;

const exported: ExportedSpan[] = [];
// The console span exporter hands each finished span to console.dir
console.dir = (item: unknown) => {
  exported.push(item as ExportedSpan);
};

// Patched on require, like Fastify's own (see telemetry-child.ts)
const http = createRequire(import.meta.url)("node:http") as typeof import("node:http");
const { shutdownTelemetry } = await import("../../src/telemetry/minimal.js");
const { createTestApp, closeTestApp } = await import("../setup.js");

// The global provider is a proxy; the SDK's own provider behind it can flush
const proxy = trace.getTracerProvider() as { getDelegate?: () => { forceFlush?: unknown } };
const sdkProvider = proxy.getDelegate?.();
if (typeof sdkProvider?.forceFlush !== "function") {
  throw new Error("the SDK tracer provider cannot be flushed: did telemetry start?");
}
const flush = () => (sdkProvider as { forceFlush(): Promise<void> }).forceFlush();

const simplify = (span: ExportedSpan) => ({
  name: span.name,
  id: span.id,
  traceId: span.traceId,
  kind: span.kind,
  parentId: span.parentSpanContext?.spanId ?? null,
  scope: span.instrumentationScope?.name ?? "",
  attributes: span.attributes,
  // Status and event attributes too: an error message is where a path would show up
  status: span.status,
  events: span.events.map((event) => ({ name: event.name, attributes: event.attributes })),
});

const app = await createTestApp();
await app.listen({ port: 0, host: "127.0.0.1" });
await flush();
const startup = exported.splice(0).map(simplify);

const address = app.server.address();
const port = typeof address === "object" && address ? address.port : 0;

type Reply = { status: number; etag: string };

function request(method: string, path: string, headers: Record<string, string> = {}) {
  return new Promise<Reply>((resolve, reject) => {
    http
      .request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
        // Read the body to the end, or the server span stays open
        res.resume();
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, etag: String(res.headers.etag ?? "") }),
        );
      })
      .on("error", reject)
      .end();
  });
}

/** One request; resolves with its status and the spans exported for it. */
async function scenario(method: string, path: string, headers: Record<string, string> = {}) {
  const reply = await request(method, path, headers);
  for (let i = 0; i < FLUSH_ATTEMPTS; i++) {
    await flush();
    if (exported.some((span) => span.kind === SPAN_KIND_SERVER)) {
      return { ...reply, spans: exported.splice(0).map(simplify) };
    }
    await sleep(FLUSH_PAUSE_MS);
  }
  // Fail here, not in the next scenario that would get the late spans
  throw new Error(`no server span for ${method} ${path}`);
}

const CSS = "/public/assets/tw-embed.css";
const plain = await scenario("GET", CSS);
const results = {
  startup,
  plain,
  range: await scenario("GET", CSS, { range: "bytes=0-9" }),
  notModified: await scenario("GET", CSS, { "if-none-match": plain.etag }),
  head: await scenario("HEAD", CSS),
  missing: await scenario("GET", "/public/nope.css"),
  directory: await scenario("GET", "/public/"),
  traversal: await scenario("GET", "/public/..%2fsrc"),
  ssr: await scenario("GET", "/create-lineitem"),
};

await closeTestApp(app);
await shutdownTelemetry();

const out = process.env.FS_CHILD_OUT;
if (!out) throw new Error("FS_CHILD_OUT is not set");
writeFileSync(out, JSON.stringify(results));
