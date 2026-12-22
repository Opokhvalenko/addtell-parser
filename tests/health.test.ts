import { strict as assert } from "node:assert";
import { test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { makeLogger } from "../src/app.js";
import { healthRouteOptions } from "../src/plugins/health.plugin.js";
import { closeTestApp, createTestApp, stubQuery } from "./setup.js";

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
        const res = await app.inject({ method: "GET", url: "/health" });
        assert.strictEqual(res.statusCode, 503, name);
        const body = JSON.parse(res.payload);
        assert.strictEqual(body.status, "down", name);
        assert.deepStrictEqual(body.checks, { db: { ok: false } }, name);
        assert.doesNotMatch(res.payload, /mongo-internal|ECONNREFUSED/, name);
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
