import { strict as assert } from "node:assert";
import { test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { makeLogger } from "../src/app.js";
import { healthRouteOptions } from "../src/plugins/health.plugin.js";
import { closeTestApp, createTestApp, createTestAppWithEnv, stubQuery } from "./setup.js";

let app: FastifyInstance;

test("Health Endpoints - GET /health should return server health status", async () => {
  app = await createTestApp();

  try {
    const response = await app.inject({
      method: "GET",
      url: "/health",
    });

    assert.strictEqual(response.statusCode, 200);
    const body = JSON.parse(response.payload);
    assert.strictEqual(body.status, "ok");
    assert.ok(body.timestamp);
  } finally {
    await closeTestApp(app);
  }
});

test("Health Endpoints - /health and /api/health are one handler", async () => {
  app = await createTestApp();

  try {
    const [health, apiHealth] = await Promise.all([
      app.inject({ method: "GET", url: "/health" }),
      app.inject({ method: "GET", url: "/api/health" }),
    ]);
    assert.strictEqual(health.statusCode, 200);
    assert.strictEqual(apiHealth.statusCode, 200);
    const keys = (payload: string) => Object.keys(JSON.parse(payload)).sort();
    assert.deepStrictEqual(keys(health.payload), ["checks", "status", "timestamp", "version"]);
    assert.deepStrictEqual(keys(apiHealth.payload), keys(health.payload));
    assert.strictEqual(JSON.parse(health.payload).checks.db.ok, true);
  } finally {
    await closeTestApp(app);
  }
});

test("Health Endpoints - the analytics stub and the 308 aliases are removed, not moved", async () => {
  app = await createTestApp();

  try {
    for (const url of ["/api/analytics/health", "/feed", "/me"]) {
      const res = await app.inject({ method: "GET", url });
      assert.strictEqual(res.statusCode, 404, url);
      assert.strictEqual(res.headers.location, undefined, url);
    }
    // Control: the routes the aliases pointed to still answer. A feed URL outside the configured
    // sources is refused before any fetch, so this needs no network
    const feed = await app.inject({
      method: "GET",
      url: "/api/feed",
      query: { url: "https://feeds.example/not-configured.xml" },
    });
    assert.strictEqual(feed.statusCode, 400);
    assert.match(feed.json().error, /not in the list of configured sources/);
    assert.strictEqual((await app.inject({ method: "GET", url: "/api/auth/me" })).statusCode, 401);
  } finally {
    await closeTestApp(app);
  }
});

test("Health Endpoints - a failed database ping is 503 down, without the error text", async () => {
  app = await createTestApp();
  const failures: Array<[string, () => Promise<unknown>]> = [
    ["rejects", () => Promise.reject(new Error("connect ECONNREFUSED mongo-internal:27017"))],
    [
      "throws",
      () => {
        throw new Error("connect ECONNREFUSED mongo-internal:27017");
      },
    ],
  ];

  try {
    for (const [name, ping] of failures) {
      const restore = stubQuery(app.prisma, "$runCommandRaw", ping);
      try {
        // Both URLs: the 503 is documented on each, and its body is the report, not an error
        for (const url of ["/health", "/api/health"]) {
          const res = await app.inject({ method: "GET", url });
          assert.strictEqual(res.statusCode, 503, `${name} ${url}`);
          const body = JSON.parse(res.payload);
          assert.strictEqual(body.status, "down", `${name} ${url}`);
          assert.deepStrictEqual(body.checks, { db: { ok: false } }, `${name} ${url}`);
          assert.deepStrictEqual(
            Object.keys(body).sort(),
            ["checks", "status", "timestamp", "version"],
            `${name} ${url}`,
          );
          assert.doesNotMatch(res.payload, /mongo-internal|ECONNREFUSED/, `${name} ${url}`);
        }
      } finally {
        restore();
      }
    }
  } finally {
    await closeTestApp(app);
  }
});

test("Health Endpoints - platform checks write no access log line, failures still do", async () => {
  // Fastify's access lines are "info"; the handler logs a failed check at "warn"
  assert.strictEqual(healthRouteOptions("info").logLevel, "warn");
  assert.strictEqual(healthRouteOptions("debug").logLevel, "warn");
  // A stricter app level is kept: the route never logs more than the app
  assert.strictEqual(healthRouteOptions("error").logLevel, "error");
  assert.strictEqual(healthRouteOptions("silent").logLevel, "silent");

  // The app's logger at "info", as in production, collecting the lines it writes
  const lines: string[] = [];
  const logged = Fastify({
    logger: {
      ...makeLogger(false),
      level: "info",
      stream: { write: (line: string) => void lines.push(line) },
    },
  });
  logged.get("/health", healthRouteOptions(logged.log.level), async (req) => {
    if (req.headers["x-fail"]) req.log.warn("health: database down");
    return { ok: true };
  });
  logged.get("/other", async () => ({ ok: true }));
  try {
    await logged.inject({ method: "GET", url: "/health" });
    // Not deepEqual with []: that assertion narrows `lines` to never[] for the rest of the test
    assert.equal(lines.length, 0, `a passing check writes nothing: ${lines.join("")}`);

    await logged.inject({ method: "GET", url: "/health", headers: { "x-fail": "1" } });
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? "", /health: database down/);

    // Control: an ordinary route still writes its access lines at the same level
    await logged.inject({ method: "GET", url: "/other" });
    assert.ok(lines.some((line) => line.includes('"incoming request"')));
  } finally {
    await logged.close();
  }
});

/** Short, so the test waits for it; production keeps the default 2 s. */
const TEST_HEALTH_CACHE_MS = 300;
const BURST = 20;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("Health Endpoints - a burst of checks pings the database once per cache time", async () => {
  app = await createTestAppWithEnv({ HEALTH_CACHE_MS: String(TEST_HEALTH_CACHE_MS) });
  let pings = 0;
  const restore = stubQuery(app.prisma, "$runCommandRaw", async () => {
    pings++;
    return { ok: 1 };
  });
  try {
    const burst = () =>
      Promise.all(
        Array.from({ length: BURST }, (_, i) =>
          app.inject({ method: "GET", url: i % 2 ? "/health" : "/api/health" }),
        ),
      );
    for (const res of await burst()) assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(pings, 1, "both routes share one ping");
    for (const res of await burst()) assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(pings, 1, "within the cache time no new ping");
    // The health route itself is never limited: the platform must not get a 429
    const res = await app.inject({ method: "GET", url: "/api/health" });
    assert.strictEqual(res.headers["x-ratelimit-limit"], undefined, "no rate limit");

    await sleep(TEST_HEALTH_CACHE_MS + 50);
    await burst();
    assert.strictEqual(pings, 2, "after the cache time, one new ping");
  } finally {
    restore();
    await closeTestApp(app);
  }
});

test("Health Endpoints - a failed check is kept for the cache time too (no retry storm)", async () => {
  app = await createTestAppWithEnv({ HEALTH_CACHE_MS: String(TEST_HEALTH_CACHE_MS) });
  let pings = 0;
  let up = false;
  const restore = stubQuery(app.prisma, "$runCommandRaw", async () => {
    pings++;
    if (!up) throw new Error("down");
    return { ok: 1 };
  });
  try {
    assert.strictEqual((await app.inject({ method: "GET", url: "/health" })).statusCode, 503);
    up = true;
    const cached = await app.inject({ method: "GET", url: "/health" });
    assert.strictEqual(cached.statusCode, 503, "the status code follows the cached result");
    assert.strictEqual(pings, 1);
    await sleep(TEST_HEALTH_CACHE_MS + 50);
    assert.strictEqual((await app.inject({ method: "GET", url: "/health" })).statusCode, 200);
    assert.strictEqual(pings, 2);
  } finally {
    restore();
    await closeTestApp(app);
  }
});
