/**
 * Runs the real server (`src/index.ts`) in a child process, the way the platform starts it, for
 * tests of what only the whole process does: signal handling, shutdown, telemetry start order.
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BACKEND_ROOT = join(import.meta.dirname, "..", "..");
const POLL_MS = 200;
/** Below the 20 s file timeout of `npm test`, so a slow start fails with the server's output. */
const START_DEADLINE_MS = 15_000;

/** A free port from the OS (PORT must be >= 1 in the schema). */
export async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/**
 * Starts `src/index.ts`, waits for /health, runs `whileUp` (by default one request to an unknown
 * route, so the exporters have something to flush), sends SIGTERM; resolves with the exit code,
 * the whole output and how long the stop took.
 */
export async function stopAfterStart(
  env: Record<string, string>,
  whileUp: (base: string) => Promise<void> = async (base) => {
    await fetch(`${base}/api/nope`).catch(() => undefined);
  },
) {
  const port = await freePort();
  // Output to a file, not a pipe: on macOS a pipe is written asynchronously and `process.exit`
  // drops what is still queued, so the lines printed while stopping would sometimes be lost
  const dir = await mkdtemp(join(tmpdir(), "adtell-server-"));
  const file = join(dir, "output.log");
  const fd = openSync(file, "w");
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: BACKEND_ROOT,
    stdio: ["ignore", fd, fd],
    env: {
      PATH: process.env.PATH ?? "",
      NODE_ENV: "test",
      DATABASE_URL: process.env.DATABASE_URL ?? "",
      JWT_SECRET: process.env.JWT_SECRET ?? "",
      COOKIE_SECRET: process.env.COOKIE_SECRET ?? "",
      PORT: String(port),
      HOST: "127.0.0.1",
      LOG_LEVEL: "info",
      CRON_ENABLE: "false",
      // @fastify/autoload loads the .ts plugins only when told it runs under a TS loader
      FASTIFY_AUTOLOAD_TYPESCRIPT: "1",
      ...env,
    },
  });
  closeSync(fd);
  const output = () => readFile(file, "utf8");
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  let exitedEarly = false;
  void exited.then(() => {
    exitedEarly = true;
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    // Up when /health answers (the pretty log transport flushes "server started" late)
    const deadline = Date.now() + START_DEADLINE_MS;
    for (;;) {
      if (exitedEarly) assert.fail(`exited before start:\n${await output()}`);
      if (Date.now() > deadline)
        assert.fail(`not up in ${START_DEADLINE_MS} ms:\n${await output()}`);
      const ok = await fetch(`${base}/health`).then(
        (res) => res.ok,
        () => false,
      );
      if (ok) break;
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    await whileUp(base);
    const stopAt = Date.now();
    child.kill("SIGTERM");
    const code = await exited;
    const ms = Date.now() - stopAt;
    return { code, output: await output(), ms };
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
}
