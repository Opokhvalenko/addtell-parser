import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, type TestContext, test } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { type IncomingEvent, MAX_STATS_RANGE_DAYS } from "../src/modules/analytics/schemas.js";
import { toRow } from "../src/modules/analytics/service.js";
import { closeTestApp, createTestAppWithEnv, signInAs, stubQuery } from "./setup.js";

/**
 * `GET /api/analytics/stats/export` on the default MongoDB store: the `/stats` query as a CSV
 * file. The Tinybird side (shared cache, read share, shared limit) is in
 * analytics-tinybird-routes.test.ts. The stats cache is off here: every request reads the
 * events its test seeded, whatever an earlier test asked.
 */
const EXPORT = "/api/analytics/stats/export";
const BOM = "\uFEFF";
const BOM_BYTES = [0xef, 0xbb, 0xbf];
const CRLF = "\r\n";
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const ROW_LIMIT_HEADER = "x-row-limit-reached";

let app: FastifyInstance;
let cookie: string;

const today = () => new Date().toISOString().slice(0, 10);
const range = () => `from=${today()}&to=${today()}`;

function get(url: string, opts: { cookie?: string; method?: "GET" | "HEAD" } = {}) {
  return app.inject({
    method: opts.method ?? "GET",
    url,
    ...(opts.cookie ? { headers: { cookie: opts.cookie } } : {}),
  });
}

/** Stores events the way the ingest does (server time, bounded fields). */
async function seed(events: IncomingEvent[]) {
  app.analyticsReporter.enqueue(events.map((e) => toRow(e)));
  await app.analyticsReporter.flush();
}

/** The body without the BOM, split into lines. */
function linesOf(res: LightMyRequestResponse): string[] {
  assert.ok(res.body.startsWith(BOM), "the body starts with the BOM");
  return res.body.slice(BOM.length).split(CRLF);
}

/**
 * Counts the MongoDB store's stats reads in one test; the real query still runs.
 * Restored after the test through `stubQuery`.
 */
function countStoreReads(t: TestContext): () => number {
  const delegate = app.prisma.analyticsEvent;
  const original = delegate.aggregateRaw.bind(delegate);
  let calls = 0;
  const restore = stubQuery(delegate, "aggregateRaw", (...args: Parameters<typeof original>) => {
    calls += 1;
    return original(...args);
  });
  t.after(restore);
  return () => calls;
}

function assertJsonError(res: LightMyRequestResponse, status: number): void {
  assert.equal(res.statusCode, status);
  assert.match(String(res.headers["content-type"]), /^application\/json/);
  assert.equal(res.headers["content-disposition"], undefined);
  assert.equal(res.json().statusCode, status);
}

describe("stats export (CSV)", () => {
  before(async () => {
    app = await createTestAppWithEnv({ ANALYTICS_STATS_CACHE_MS: "0" });
    cookie = await signInAs(app, "export@example.com");
  });
  after(async () => closeTestApp(app));
  beforeEach(async () => {
    await app.analyticsReporter.flush();
    await app.prisma.analyticsEvent.deleteMany();
  });

  test("a guest gets 401 JSON", async () => {
    assertJsonError(await get(`${EXPORT}?${range()}`), 401);
  });

  test("returns the query as a CSV attachment: columns in request order, formulas neutralised", async () => {
    await seed([
      { event: "bidWon", adapter: "appnexus", cpm: 2 },
      { event: "bidWon", adapter: "appnexus", cpm: 4 },
      { event: "bidRequested", adapter: '=HYPERLINK("x")', cpm: 9 },
      { event: "pageLoad", adapter: "адаптер" },
    ]);
    const res = await get(`${EXPORT}?${range()}&groupBy=adapter&metrics=count,wins,cpmAvg`, {
      cookie,
    });
    assert.equal(res.statusCode, HTTP_OK);
    assert.equal(res.headers["content-type"], "text/csv; charset=utf-8");
    assert.equal(
      res.headers["content-disposition"],
      `attachment; filename="stats_${today()}_${today()}.csv"`,
    );
    assert.equal(res.headers[ROW_LIMIT_HEADER], "false");
    assert.match(String(res.headers["cache-control"]), /no-store/);
    // Mongo sorts strings by code point: "=" < "a" < Cyrillic
    assert.deepEqual(linesOf(res), [
      "adapter,count,wins,cpmAvg",
      `"'=HYPERLINK(""x"")",1,0,`,
      "appnexus,2,2,3",
      "адаптер,1,0,",
    ]);
  });

  test("the BOM is sent once, as UTF-8 bytes", async () => {
    const res = await get(`${EXPORT}?${range()}`, { cookie });
    const bytes = [...res.rawPayload.subarray(0, BOM_BYTES.length + 1)];
    assert.deepEqual(bytes.slice(0, BOM_BYTES.length), BOM_BYTES);
    assert.notEqual(bytes[BOM_BYTES.length], BOM_BYTES[0]);
  });

  test("no events in the range → the header row only", async () => {
    const res = await get(`${EXPORT}?${range()}`, { cookie });
    assert.equal(res.statusCode, HTTP_OK);
    assert.deepEqual(linesOf(res), ["day,count"]);
    assert.equal(res.headers[ROW_LIMIT_HEADER], "false");
  });

  describe("unknown group or metric keys → 400 JSON before any store read", () => {
    const STATS = "/api/analytics/stats";
    const cases = [
      { url: EXPORT, keys: "groupBy=foo&metrics=bar", field: "groupBy" },
      { url: STATS, keys: "groupBy=foo", field: "groupBy" },
      { url: STATS, keys: "metrics=bar", field: "metrics" },
      { url: STATS, keys: "groupBy=day&metrics=bar", field: "metrics" },
      { url: EXPORT, keys: "groupBy=Day", field: "groupBy" },
    ];
    for (const { url, keys, field } of cases) {
      test(`${url}?${keys} → 400 about ${field}`, async (t) => {
        const reads = countStoreReads(t);
        const res = await get(`${url}?${range()}&${keys}`, { cookie });
        assertJsonError(res, HTTP_BAD_REQUEST);
        const { error } = res.json<{ error: string }>();
        assert.match(error, new RegExp(`^${field} must be a comma-separated list of: `));
        assert.doesNotMatch(error, /foo|bar|Day/);
        assert.equal(reads(), 0, "the store is not read");
      });
    }

    test("control: a known key reads the store once", async (t) => {
      const reads = countStoreReads(t);
      const res = await get(`${STATS}?${range()}&groupBy=event`, { cookie });
      assert.equal(res.statusCode, HTTP_OK);
      assert.equal(reads(), 1);
    });
  });

  describe("slices and filters", () => {
    beforeEach(async () => {
      await seed([
        { event: "bidWon", adapter: "adtell", creativeId: "=cmd|' /C calc'!A0", cpm: 0.125 },
        { event: "bidWon", adapter: "adtell", creativeId: "c-1", cpm: 2 },
        { event: "bidWon", adapter: "prebid", creativeId: "c-1", cpm: 2 },
        { event: "bidResponse", adapter: "prebid", creativeId: "c-1", cpm: 2 },
      ]);
    });

    test("a formula-like creativeId under groupBy=creativeId is neutralised", async () => {
      const res = await get(`${EXPORT}?${range()}&groupBy=creativeId,cpm&metrics=count`, {
        cookie,
      });
      assert.equal(res.statusCode, HTTP_OK, res.body);
      assert.deepEqual(linesOf(res), [
        "creativeId,cpm,count",
        "'=cmd|' /C calc'!A0,0.13,1",
        "c-1,2,3",
      ]);
    });

    test("the same rows as /stats with the same filters, in the same order", async () => {
      const query = `${range()}&groupBy=adapter,creativeId&metrics=count,bids&event=bidWon&cpmMin=1`;
      const stats = await get(`/api/analytics/stats?${query}`, { cookie });
      const file = await get(`${EXPORT}?${query}`, { cookie });
      assert.deepEqual(stats.json(), [
        { adapter: "adtell", creativeId: "c-1", count: 1, bids: 1 },
        { adapter: "prebid", creativeId: "c-1", count: 1, bids: 0 },
      ]);
      assert.deepEqual(linesOf(file), [
        "adapter,creativeId,count,bids",
        "adtell,c-1,1,1",
        "prebid,c-1,1,0",
      ]);
    });

    test("today's FE call (limit=100, no filter) answers as before", async () => {
      const res = await get(`${EXPORT}?${range()}&groupBy=day&metrics=count&limit=100`, {
        cookie,
      });
      assert.deepEqual(linesOf(res), ["day,count", `${today()},4`]);
      assert.equal(res.headers[ROW_LIMIT_HEADER], "false");
    });
  });

  describe("row limit", () => {
    beforeEach(async () => {
      await seed([
        { event: "pageLoad", adapter: "a" },
        { event: "pageLoad", adapter: "b" },
        { event: "pageLoad", adapter: "c" },
      ]);
    });
    const exportWith = (limit: number) =>
      get(`${EXPORT}?${range()}&groupBy=adapter&limit=${limit}`, { cookie });

    test("fewer groups than the limit → all rows, header false", async () => {
      const res = await exportWith(4);
      assert.equal(linesOf(res).length, 4);
      assert.equal(res.headers[ROW_LIMIT_HEADER], "false");
    });

    test("exactly `limit` groups → header true (there may be more)", async () => {
      const res = await exportWith(3);
      assert.equal(linesOf(res).length, 4);
      assert.equal(res.headers[ROW_LIMIT_HEADER], "true");
    });

    test("more groups than the limit → `limit` rows, header true", async () => {
      const res = await exportWith(2);
      assert.deepEqual(linesOf(res), ["adapter,count", "a,1", "b,1"]);
      assert.equal(res.headers[ROW_LIMIT_HEADER], "true");
    });
  });

  test("an unknown query key is a 400 JSON naming no input, as on /stats", async () => {
    await seed([{ event: "pageLoad", adapter: "a" }]);
    for (const url of [EXPORT, "/api/analytics/stats"]) {
      const res = await get(`${url}?${range()}&debug=1`, { cookie });
      assert.equal(res.statusCode, 400, url);
      assert.deepEqual(res.json(), { error: "Unknown query parameter", statusCode: 400 }, url);
    }
  });

  const invalid: Array<[string, string]> = [
    ["a day that does not exist", "from=2026-04-31&to=2026-05-10"],
    ["from after to", "from=2026-03-02&to=2026-03-01"],
    [`a range over ${MAX_STATS_RANGE_DAYS} days`, "from=2026-01-01&to=2026-12-31"],
    ["a format other than csv", `${range()}&format=xlsx`],
    ["a line break in a date", `from=${today()}%0d%0aX-Injected:1&to=${today()}`],
    ["a repeated date", `from=${today()}&from=2026-01-01&to=${today()}`],
    ["a missing date", `from=${today()}`],
    ["a limit over 1000", `${range()}&limit=1001`],
  ];
  for (const [name, query] of invalid) {
    test(`${name} → 400 JSON, no file`, async () => {
      const res = await get(`${EXPORT}?${query}`, { cookie });
      assertJsonError(res, HTTP_BAD_REQUEST);
      assert.equal(res.headers["x-injected"], undefined);
    });
  }

  test("a store failure is a generic 500 JSON, no file", async () => {
    const restore = stubQuery(app.prisma.analyticsEvent, "aggregateRaw", () =>
      Promise.reject(new Error("getaddrinfo ENOTFOUND analytics.internal")),
    );
    try {
      const res = await get(`${EXPORT}?${range()}`, { cookie });
      assertJsonError(res, 500);
      assert.deepEqual(res.json(), { error: "Internal Server Error", statusCode: 500 });
    } finally {
      restore();
    }
  });

  for (const url of [EXPORT, "/api/analytics/stats"]) {
    test(`HEAD ${url} is not a route (404), signed in or not`, async () => {
      assert.equal((await get(`${url}?${range()}`, { cookie, method: "HEAD" })).statusCode, 404);
      assert.equal((await get(`${url}?${range()}`, { method: "HEAD" })).statusCode, 404);
    });
  }
});
