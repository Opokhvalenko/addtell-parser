// First import on purpose: telemetry must start before the app's modules load (see start.ts)
import "./telemetry/start.js";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { shutdownTelemetry } from "./telemetry/index.js";

/** A shutdown that hangs (open keep-alive, stuck driver) exits anyway; Render waits 30 s. */
const CLOSE_TIMEOUT_MS = 10_000;
/**
 * Each of the two steps (server, then telemetry) gets at most this. Both together stay under
 * CLOSE_TIMEOUT_MS, so a slow telemetry flush ends with its own message, not the hard exit.
 */
const STEP_TIMEOUT_MS = 4_000;

let app: FastifyInstance | undefined;
let closing = false;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Rejects when `promise` takes longer than `ms`. The timer is not unref'd on purpose: a close
 * stuck on a promise with nothing else pending would otherwise end the process with code 0.
 */
async function withTimeout(promise: Promise<unknown>, ms: number, label: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The only signal handlers in the app, registered before the app is built: Render may stop a
 * deploy that is still starting. A second signal while closing is ignored.
 */
async function close(sig: string): Promise<void> {
  if (closing) return;
  closing = true;
  setTimeout(() => process.exit(1), CLOSE_TIMEOUT_MS).unref();
  if (app) app.log.info({ sig }, "shutting down");
  else process.stderr.write(`shutting down (${sig}) before the server started\n`);
  let failed = false;
  try {
    // The server first: stop taking requests, so spans of the last ones still reach the exporter
    if (app) await withTimeout(app.close(), STEP_TIMEOUT_MS, "server close");
  } catch (error) {
    failed = true;
    app?.log.error(error, "error while closing the server");
  } finally {
    try {
      await withTimeout(shutdownTelemetry(), STEP_TIMEOUT_MS, "telemetry shutdown");
    } catch (error) {
      // Lost spans are not a failed stop: the server closed, so the exit code stays as it is
      process.stderr.write(`error while stopping telemetry: ${errorText(error)}\n`);
    }
  }
  process.exit(failed ? 1 : 0);
}
process.on("SIGINT", () => void close("SIGINT"));
process.on("SIGTERM", () => void close("SIGTERM"));

async function start(): Promise<void> {
  app = await buildApp();
  // A signal that arrived while building already exits; do not start listening on top of it
  if (closing) return;
  const port = Number(app.config.PORT ?? 3000);
  const host = app.config.HOST ?? "0.0.0.0";
  try {
    const address = await app.listen({ port, host });
    if (!closing) app.log.info({ address }, "server started");
  } catch (err) {
    // `close()` owns the exit when a signal interrupted the start
    if (closing) return;
    app.log.error(err, "failed to start server");
    process.exit(1);
  }
}

start().catch((error: unknown) => {
  if (closing) return;
  process.stderr.write(`failed to start: ${errorText(error)}\n`);
  process.exit(1);
});
