import { strict as assert } from "node:assert";
import { test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { makeLogger } from "../src/app.js";
import { healthRouteOptions } from "../src/plugins/health.plugin.js";
import { closeTestApp, createTestApp } from "./setup.js";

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
