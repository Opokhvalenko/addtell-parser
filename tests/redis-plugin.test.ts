import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { Writable } from "node:stream";
import { after, describe, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import configPlugin, { loadConfig } from "../src/config/index.js";
import redisPlugin, {
  markReady,
  REDIS_BOOT_WAIT_MS,
  REDIS_DISCONNECT_TIMEOUT_MS,
  REDIS_ERROR_LOG_INTERVAL_MS,
  REDIS_FIRST_CONNECT_GRACE_MS,
  REDIS_QUIT_TIMEOUT_MS,
  redisErrorLevel,
} from "../src/plugins/redis.plugin.js";
import { redisErrorCode } from "../src/utils/redis-cache.js";
import { freePort } from "./fixtures/server-process.js";
import { REDIS_TEST_URL } from "./redis-test-url.js";
import { closeTestApp, createTestApp } from "./setup.js";

/** Stands for a real password (random, so no secret literal). */
const PASSWORD_SENTINEL = `pw-${randomUUID()}`;
/** pino's numeric levels. */
const LEVEL_INFO = 30;
const LEVEL_WARN = 40;
/** Generous bound on top of a fixed wait: proves «it ends», not a millisecond figure. */
const SLACK_MS = 1_000;
const BACKEND_ROOT = join(import.meta.dirname, "..");

type Captured = { lines: Array<Record<string, unknown>>; text: () => string };

function captureLogs(): { stream: Writable; captured: Captured } {
  const raw: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      raw.push(chunk.toString());
      done();
    },
  });
  const captured: Captured = {
    get lines() {
      return raw
        .join("")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
    text: () => raw.join(""),
  };
  return { stream, captured };
}

/** A bare app with the config and the Redis plugin only (no database needed). */
async function redisApp(
  redisUrl: string,
  opts: { now?: () => number; stream?: Writable } = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.stream ? { level: "info", stream: opts.stream } : false,
  });
  await app.register(configPlugin, { config: { ...loadConfig(), REDIS_URL: redisUrl } });
  await app.register(redisPlugin, opts.now ? { now: opts.now } : {});
  await app.ready();
  return app;
}

/** A TCP server that accepts connections and never replies. */
async function silentServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => sockets.add(socket));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * ioredis keeps one `ready` listener of its own while it connects (its connect() promise), and
 * the plugin's `markReady` waits for the first `ready`; any other one would be the plugin's start
 * wait left behind. (`listeners()` returns the original function of a `once` listener.)
 */
function ownReadyListenersOnly(app: FastifyInstance): boolean {
  const others = (app.redis?.listeners("ready") ?? []).filter((l) => l !== markReady);
  return others.length <= 1;
}

async function waitFor(check: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("Redis plugin: off", () => {
  for (const url of ["", "   "]) {
    test(`REDIS_URL=${JSON.stringify(url)} opens nothing and app.redis is null`, async () => {
      const app = await redisApp(url);
      try {
        assert.equal(app.redis, null);
      } finally {
        await app.close();
      }
    });
  }

  test("the full app has no Redis client by default (the test preload empties REDIS_URL)", async () => {
    const app = await createTestApp();
    try {
      assert.equal(app.redis, null);
    } finally {
      await closeTestApp(app);
    }
  });
});

describe("Redis plugin: start", () => {
  test("waits for a reachable Redis, so the first request can already use it", async () => {
    const app = await redisApp(REDIS_TEST_URL);
    try {
      assert.equal(app.redis?.status, "ready");
      assert.equal(await app.redis?.ping(), "PONG");
    } finally {
      await app.close();
    }
  });

  test("a refused connection does not stop the start and leaves no ready listener", async () => {
    const port = await freePort();
    const started = Date.now();
    const app = await redisApp(`redis://127.0.0.1:${port}`);
    try {
      assert.ok(Date.now() - started < REDIS_BOOT_WAIT_MS + SLACK_MS);
      assert.notEqual(app.redis?.status, "ready");
      assert.ok(ownReadyListenersOnly(app), "a ready listener was left behind");
    } finally {
      await app.close();
    }
  });

  test("a server that never answers costs the start at most the boot wait", async () => {
    const silent = await silentServer();
    try {
      // The password makes the client wait for an AUTH reply that never comes
      const url = `redis://:${PASSWORD_SENTINEL}@127.0.0.1:${silent.port}`;
      for (let build = 0; build < 2; build += 1) {
        const started = Date.now();
        const app = await redisApp(url);
        try {
          const took = Date.now() - started;
          // The AUTH times out after the command timeout, which ends the wait early
          assert.ok(took < REDIS_BOOT_WAIT_MS + SLACK_MS, `started after ${took} ms`);
          assert.notEqual(app.redis?.status, "ready");
          assert.ok(ownReadyListenersOnly(app), "a ready listener was left behind");
        } finally {
          await app.close();
        }
      }
    } finally {
      await silent.close();
    }
  });
});

describe("Redis plugin: close", () => {
  test("a connected client ends and the process exits by itself", async () => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--import",
        "./tests/test-env.mjs",
        "tests/fixtures/redis-close-child.ts",
      ],
      { cwd: BACKEND_ROOT, env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    const [code] = (await once(child, "close")) as [number | null];
    clearTimeout(timer);

    assert.equal(code, 0, stderr);
    assert.match(stdout, /status=end/);
  });

  test("a QUIT that gets no reply ends within its limit through disconnect()", async () => {
    const silent = await silentServer();
    try {
      // No password: the client is ready at once, then QUIT waits for a reply that never comes
      const app = await redisApp(`redis://127.0.0.1:${silent.port}`);
      const client = app.redis;
      assert.equal(client?.status, "ready");
      const started = Date.now();
      await app.close();
      const took = Date.now() - started;
      const limit = REDIS_QUIT_TIMEOUT_MS + REDIS_DISCONNECT_TIMEOUT_MS;
      assert.ok(took < limit + SLACK_MS, `close took ${took} ms`);
      assert.equal(client?.status, "end");
    } finally {
      await silent.close();
    }
  });

  test("an unreachable Redis does not hold up close()", async () => {
    const port = await freePort();
    const app = await redisApp(`redis://127.0.0.1:${port}`);
    const client = app.redis;
    const started = Date.now();
    await app.close();
    assert.ok(Date.now() - started < REDIS_QUIT_TIMEOUT_MS + SLACK_MS);
    assert.equal(client?.status, "end");
  });
});

describe("Redis plugin: error log", () => {
  const apps: FastifyInstance[] = [];
  after(async () => {
    for (const app of apps) await app.close();
  });

  test("logs the error code at most once a minute, never the URL or the password", async () => {
    let clock = 1_000_000;
    const { stream, captured } = captureLogs();
    const port = await freePort();
    const url = `redis://:${PASSWORD_SENTINEL}@127.0.0.1:${port}`;
    const app = await redisApp(url, { now: () => clock, stream });
    apps.push(app);
    const errorLines = () => captured.lines.filter((l) => l.msg === "[redis] connection error");

    await waitFor(() => errorLines().length === 1, 5_000);
    assert.equal(errorLines()[0]?.code, "ECONNREFUSED");
    assert.equal(
      errorLines()[0]?.level,
      LEVEL_INFO,
      "a refused first connect at the start is info",
    );

    // The same minute: more errors, no new line
    const error = Object.assign(new Error(`connect ECONNREFUSED 127.0.0.1:${port} ${url}`), {
      code: "ECONNREFUSED",
    });
    app.redis?.emit("error", error);
    app.redis?.emit("error", error);
    // One gate for both levels: a warning-level code in the same minute waits for it too
    app.redis?.emit("error", Object.assign(new Error("WRONGPASS"), { code: "WRONGPASS" }));
    assert.equal(errorLines().length, 1);

    // A minute later (past the grace) the same error is a warning
    clock += REDIS_ERROR_LOG_INTERVAL_MS;
    app.redis?.emit("error", error);
    assert.equal(errorLines().length, 2);
    assert.equal(errorLines()[1]?.level, LEVEL_WARN);

    assert.ok(!captured.text().includes(PASSWORD_SENTINEL), "a log line carries the password");
    assert.ok(!captured.text().includes(`127.0.0.1:${port}`), "a log line carries the address");
  });

  // ABE-R39: the socket opens (`connect`), then the AUTH gets no reply within the command
  // timeout, as on a cold Upstash; ioredis reports `TIMEOUT` and reconnects
  test("a cold AUTH timeout at the start is info; the same a minute later is a warning", async () => {
    let clock = 1_000_000;
    const { stream, captured } = captureLogs();
    const silent = await silentServer();
    try {
      const app = await redisApp(`redis://:${PASSWORD_SENTINEL}@127.0.0.1:${silent.port}`, {
        now: () => clock,
        stream,
      });
      try {
        const errorLines = () => captured.lines.filter((l) => l.msg === "[redis] connection error");
        await waitFor(() => errorLines().length === 1, 5_000);
        assert.equal(errorLines()[0]?.code, "TIMEOUT");
        assert.equal(errorLines()[0]?.level, LEVEL_INFO, "a cold AUTH timeout is info");

        clock += REDIS_ERROR_LOG_INTERVAL_MS;
        app.redis?.emit("error", new Error("Command timed out"));
        assert.equal(errorLines().length, 2);
        assert.equal(errorLines()[1]?.level, LEVEL_WARN);
      } finally {
        await app.close();
      }
    } finally {
      await silent.close();
    }
  });

  for (const [name, error] of [
    ["ECONNRESET", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })],
    ["TIMEOUT", new Error("Command timed out")],
  ] as const) {
    test(`after the client has been ready once, ${name} is a warning`, async () => {
      const { stream, captured } = captureLogs();
      const app = await redisApp(REDIS_TEST_URL, { stream });
      apps.push(app);
      assert.equal(app.redis?.status, "ready");
      app.redis?.emit("error", error);
      const lines = captured.lines.filter((l) => l.msg === "[redis] connection error");
      assert.equal(lines.length, 1);
      assert.equal(lines[0]?.code, name);
      assert.equal(lines[0]?.level, LEVEL_WARN);
    });
  }
});

describe("redisErrorLevel", () => {
  const coldStart = { readyOnce: false, sinceStartMs: 0 };

  // TIMEOUT: before the first ready the only command is the AUTH of the handshake (ABE-R39)
  for (const code of ["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "TIMEOUT"]) {
    test(`${code} before the first ready, within the grace → info`, () => {
      assert.equal(redisErrorLevel({ ...coldStart, code }), "info");
      assert.equal(
        redisErrorLevel({ ...coldStart, sinceStartMs: REDIS_FIRST_CONNECT_GRACE_MS - 1, code }),
        "info",
      );
    });
  }

  for (const code of ["ETIMEDOUT", "TIMEOUT"]) {
    test(`${code} once the grace has passed → warn`, () => {
      assert.equal(
        redisErrorLevel({ readyOnce: false, sinceStartMs: REDIS_FIRST_CONNECT_GRACE_MS, code }),
        "warn",
      );
    });
  }

  // A wrong password, an unknown host or an error without a code
  for (const code of ["WRONGPASS", "NOAUTH", "ENOTFOUND", "Error", "unknown"]) {
    test(`${code} at the start → warn`, () => {
      assert.equal(redisErrorLevel({ ...coldStart, code }), "warn");
    });
  }

  for (const code of ["ECONNRESET", "TIMEOUT"]) {
    test(`${code} after the client has been ready once → warn`, () => {
      assert.equal(redisErrorLevel({ readyOnce: true, sinceStartMs: 0, code }), "warn");
    });
  }
});

// The code the level is decided on: never the message, which carries the host
describe("redisErrorCode", () => {
  test("ioredis' command timeout → TIMEOUT", () => {
    assert.equal(redisErrorCode(new Error("Command timed out")), "TIMEOUT");
  });

  test("a system error → its code", () => {
    const err = Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:6379"), {
      code: "ECONNREFUSED",
    });
    assert.equal(redisErrorCode(err), "ECONNREFUSED");
  });

  test("an Error without a code → its name; a non-Error → unknown (both warn at the start)", () => {
    assert.equal(redisErrorCode(new TypeError("boom")), "TypeError");
    for (const value of ["text", null, undefined, { code: "ECONNRESET" }]) {
      assert.equal(redisErrorCode(value), "unknown");
      assert.equal(
        redisErrorLevel({ readyOnce: false, sinceStartMs: 0, code: redisErrorCode(value) }),
        "warn",
      );
    }
  });
});
