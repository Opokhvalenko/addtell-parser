/**
 * Run by tests/telemetry-start.test.ts in a child process: the SDK registers global providers
 * that cannot be reset inside the test runner. Starts telemetry the way src/index.ts does, a
 * second time on purpose, makes one outgoing http call, records one span and prints whether it
 * was recorded and the resource attributes the span carries (JSON, so the test does not depend
 * on the console exporter's format).
 */
import "../../src/telemetry/start.js";
import http from "node:http";
import { createRequire } from "node:module";
import { trace } from "@opentelemetry/api";
import { initializeTelemetry, shutdownTelemetry } from "../../src/telemetry/minimal.js";

initializeTelemetry();

// The instrumentation patches http when a CommonJS module requires it (in the app, Fastify);
// the ESM default import is the same object, so it sees the patch from then on
createRequire(import.meta.url)("node:http");

// One outgoing call through the instrumented http module, to a URL with a path and a query a
// user might have chosen (the test serves it): its CLIENT span must keep only scheme and host
const target = process.env.CHILD_OUTGOING_URL;
if (target) {
  await new Promise<void>((resolve, reject) => {
    http
      .get(target, (res) => {
        res.resume();
        res.on("end", resolve);
      })
      .on("error", reject);
  });
}

const span = trace.getTracer("telemetry-child").startSpan("child-probe-span");
const recording = span.isRecording();
// An SDK span carries its resource; the no-op span of a stopped SDK has none
const resource = (span as { resource?: { attributes: Record<string, unknown> } }).resource;
span.end();
await shutdownTelemetry();
process.stdout.write(`\nRECORDING=${recording}\n`);
process.stdout.write(`RESOURCE=${JSON.stringify(resource?.attributes ?? null)}\n`);
