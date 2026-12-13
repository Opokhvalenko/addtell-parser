import { strict as assert } from "node:assert";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { closeTestApp, createTestApp, createTestAppWithEnv } from "./setup.js";

const TOKEN = "ab".repeat(32);
const METRICS_PER_MINUTE = 30;

describe("/metrics without a configured token", () => {
  let app: FastifyInstance;
  before(async () => {
    app = await createTestAppWithEnv({ METRICS_TOKEN: "" });
  });
  after(() => closeTestApp(app));

  test("the route does not exist", async () => {
    const res = await app.inject({ method: "GET", url: "/metrics" });
    assert.equal(res.statusCode, 404);
    const withBearer = await app.inject({
      method: "GET",
      url: "/metrics",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(withBearer.statusCode, 404);
  });
});

describe("/metrics with a token", () => {
  let app: FastifyInstance;
  before(async () => {
    app = await createTestAppWithEnv({ METRICS_TOKEN: TOKEN });
  });
  after(() => closeTestApp(app));

  const scrape = (authorization?: string, ip = "198.51.100.20") =>
    app.inject({
      method: "GET",
      url: "/metrics",
      headers: authorization === undefined ? {} : { authorization },
      remoteAddress: ip,
    });

  test("a scraper with the token reads the metrics, uncached, without a session", async () => {
    const res = await scrape(`Bearer ${TOKEN}`);
    assert.equal(res.statusCode, 200);
    assert.match(res.headers["cache-control"] ?? "", /no-store/);
    assert.match(res.body, /ingest_events_total/);
    assert.match(res.body, /# TYPE http_request_duration_seconds histogram/);
  });

  test("the scheme name is case-insensitive", async () => {
    assert.equal((await scrape(`bearer ${TOKEN}`)).statusCode, 200);
  });

  for (const [name, header] of [
    ["no header", undefined],
    ["an empty bearer", "Bearer "],
    ["a short token (other length)", "Bearer abc"],
    ["a long token (other length)", `Bearer ${TOKEN}${TOKEN}`],
    ["a wrong token of the same length", `Bearer ${"cd".repeat(32)}`],
    ["two spaces", `Bearer  ${TOKEN}`],
    ["Basic auth", `Basic ${Buffer.from(`x:${TOKEN}`).toString("base64")}`],
    ["the token alone", TOKEN],
  ] as const) {
    test(`${name} → 401 with a Bearer challenge and no details`, async () => {
      const res = await scrape(header);
      assert.equal(res.statusCode, 401);
      assert.equal(res.headers["www-authenticate"], "Bearer");
      assert.doesNotMatch(res.body, /ingest_events_total|token/i);
    });
  }

  test("an unmatched URL is one `unmatched` label: no path or query in the metrics", async () => {
    await app.inject({ method: "GET", url: "/nope-a1b2?secret=s3cr3t" });
    const body = (await scrape(`Bearer ${TOKEN}`)).body;
    assert.match(
      body,
      /http_request_duration_seconds_count\{[^}]*route="unmatched"[^}]*status="404"/,
    );
    assert.doesNotMatch(body, /nope-|s3cr3t/);
    assert.doesNotMatch(body, /route="\/metrics"/, "the scrape itself is not timed");
  });

  test("scrapes are rate limited per client", async () => {
    let last = 0;
    for (let i = 0; i <= METRICS_PER_MINUTE; i++) {
      last = (await scrape(`Bearer ${TOKEN}`, "198.51.100.21")).statusCode;
    }
    assert.equal(last, 429);
  });
});

describe("/metrics token setting", () => {
  test("a token that is not 64 hex characters stops the server", async () => {
    await assert.rejects(createTestAppWithEnv({ METRICS_TOKEN: "short" }));
  });

  test("the default test app has no token, so no route", async () => {
    const app = await createTestApp();
    try {
      assert.equal((await app.inject({ method: "GET", url: "/metrics" })).statusCode, 404);
    } finally {
      await closeTestApp(app);
    }
  });
});
