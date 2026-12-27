import { strict as assert } from "node:assert";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { Redis } from "ioredis";
import { openFreshnessMs, statsRedisKey } from "../src/modules/analytics/redis-values.js";
import { type AudienceSummary, summaryWindow } from "../src/modules/analytics/service.js";
import { parseStatsQuery } from "../src/modules/analytics/stats-query.js";
import { REDIS_TEST_URL } from "./redis-test-url.js";
import { closeTestApp, createTestAppWithEnv } from "./setup.js";

/**
 * The analytics reads on Tinybird with the Redis cache, against the test Redis and a stubbed
 * Tinybird (as in analytics-tinybird-routes.test.ts). «App A» fills Redis, a new «app B» (empty
 * memory, same Redis) stands for the process after a restart or a wake-up. Each app is closed
 * before Redis is checked: the close waits for the cache's writes.
 */
const SQL_HOST = "clickhouse.tinybird.test";
const API_HOST = "api.tinybird.test";
const TINYBIRD_ENV = {
  ANALYTICS_STORE: "tinybird",
  TINYBIRD_API_URL: `https://${API_HOST}`,
  TINYBIRD_SQL_URL: `https://${SQL_HOST}`,
  TINYBIRD_APPEND_TOKEN: "test-append-token",
  TINYBIRD_READ_TOKEN: "test-read-token",
  ANALYTICS_GLOBAL_EVENTS_PER_MINUTE: "200",
  TINYBIRD_DAILY_STATS_READS: "300",
  REDIS_URL: REDIS_TEST_URL,
};
const FRESH_MS = 1_800_000;
/** Freshness of a range not yet ended: the source constant, clamped by FRESH_MS. */
const OPEN_FRESH_MS = openFreshnessMs(FRESH_MS);
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const SUMMARY_KEEP_MS = 26 * 60 * 60_000;
const HTTP_OK = 200;
const HTTP_UNAVAILABLE = 503;
const HTTP_SERVER_ERROR = 500;
const NS_PREFIX = "adtell:test:";
/** Two requests behind a silent Redis: well above 2 × the 300 ms command timeout + sign-in. */
const SILENT_GUARD_MS = 5_000;

type Answer = () => Response;
const EMPTY_RESULT: Answer = () => new Response("", { status: HTTP_OK });
const OUTAGE: Answer = () => new Response("", { status: HTTP_SERVER_ERROR });
/** JSONEachRow, as Tinybird answers a stats query. */
const rowsAnswer =
  (rows: ReadonlyArray<Record<string, string | number | null>>): Answer =>
  () =>
    new Response(rows.map((row) => JSON.stringify(row)).join("\n"), { status: HTTP_OK });

const realFetch = globalThis.fetch;
let sqlCalls = 0;
let sqlAnswer: Answer = EMPTY_RESULT;
const stubFetch: typeof fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === API_HOST) return new Response("", { status: HTTP_SERVER_ERROR });
  if (url.hostname !== SQL_HOST) throw new Error(`unexpected fetch to ${url.hostname}`);
  sqlCalls += 1;
  return sqlAnswer();
};

const opened: FastifyInstance[] = [];
async function tinybirdApp(env: Record<string, string> = {}): Promise<FastifyInstance> {
  globalThis.fetch = stubFetch;
  sqlCalls = 0;
  const app = await createTestAppWithEnv({ ...TINYBIRD_ENV, ...env });
  opened.push(app);
  return app;
}
async function close(app: FastifyInstance): Promise<void> {
  const index = opened.indexOf(app);
  if (index !== -1) opened.splice(index, 1);
  await closeTestApp(app);
}

const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);
/** `day` shifted by `days` (UTC): a range built from one captured day, not from a second clock read. */
const shiftDay = (day: string, days: number) =>
  new Date(Date.parse(day) + days * DAY_MS).toISOString().slice(0, 10);
const window = () => summaryWindow(new Date());
// Written out, not built with redisNamespace: the test pins the key format (AC 3)
const summaryKey = (day: string) => `adtell:test:v1:tinybird:summary:${day}`;
function statsKey(query: Record<string, string | number>): string {
  const parsed = parseStatsQuery({ from: today(), to: today(), ...query });
  return `adtell:test:v1:tinybird:stats:${statsRedisKey(parsed)}`;
}
function statsUrl(path: "stats" | "stats/export", query: Record<string, string | number>) {
  const params = new URLSearchParams({ from: today(), to: today() });
  for (const [name, value] of Object.entries(query)) params.set(name, String(value));
  return `/api/analytics/${path}?${params}`;
}

async function signIn(app: FastifyInstance): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: {
      email: `redis-${Date.now()}-${Math.random()}@example.com`,
      password: "password-123",
    },
  });
  return `token=${res.cookies.find((c) => c.name === "token")?.value ?? ""}`;
}
async function getAs(app: FastifyInstance, url: string) {
  const cookie = await signIn(app);
  return app.inject({ method: "GET", url, headers: { cookie } });
}
const summary = (app: FastifyInstance) =>
  app.inject({ method: "GET", url: "/api/analytics/summary" });

function summaryOf(counts: number): AudienceSummary {
  const w = window();
  return { from: w.fromDay, to: w.toDay, pageViews: counts, auctions: counts, bids: 1, wins: 0 };
}

describe("analytics reads with the Redis cache", () => {
  let redis: Redis;

  /** GET and SET calls the test Redis has served so far (its own counters). */
  async function getSetCalls(): Promise<{ get: number; set: number }> {
    const info = await redis.info("commandstats");
    const calls = (name: string) =>
      Number(new RegExp(`cmdstat_${name}:calls=(\\d+)`).exec(info)?.[1] ?? 0);
    return { get: calls("get"), set: calls("set") };
  }
  async function entry(key: string): Promise<{ at: number; value: unknown } | null> {
    const raw = await redis.get(key);
    return raw === null ? null : (JSON.parse(raw) as { at: number; value: unknown });
  }
  async function clearTestKeys() {
    const keys = await redis.keys(`${NS_PREFIX}*`);
    if (keys.length > 0) await redis.del(...keys);
  }

  before(async () => {
    redis = new Redis(REDIS_TEST_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
    await redis.connect();
  });
  beforeEach(async () => {
    sqlAnswer = EMPTY_RESULT;
    await clearTestKeys();
  });
  afterEach(async () => {
    for (const app of [...opened]) await close(app);
    globalThis.fetch = realFetch;
  });
  after(async () => {
    await clearTestKeys();
    await redis.quit();
  });

  describe("read-through survives a restart", () => {
    test("/summary: app B answers from Redis with no Tinybird read", async () => {
      const a = await tinybirdApp();
      const first = await summary(a);
      assert.equal(first.statusCode, HTTP_OK);
      assert.equal(sqlCalls, 1);
      await close(a);

      const stored = await entry(summaryKey(today()));
      assert.deepEqual(stored?.value, first.json());
      assert.ok(
        typeof stored?.at === "number" && stored.at <= Date.now(),
        `stored at ${stored?.at} is a past time`,
      );
      const ttl = await redis.pttl(summaryKey(today()));
      assert.ok(ttl > 0 && ttl <= SUMMARY_KEEP_MS, `PTTL ${ttl}`);

      const b = await tinybirdApp();
      const second = await summary(b);
      assert.equal(second.statusCode, HTTP_OK);
      assert.equal(sqlCalls, 0);
      assert.equal(second.body, first.body);
    });

    test("/stats and /stats/export: one key, the same rows, bytes and row-limit header", async () => {
      // Shapes the cache must keep: unicode, a null group value, a float metric
      sqlAnswer = rowsAnswer([
        { adapter: "appnexus", count: 3, cpmAvg: 0.4375 },
        { adapter: null, count: 4, cpmAvg: null },
      ]);
      const query = { groupBy: "adapter", metrics: "count,cpmAvg", limit: 2 };
      const a = await tinybirdApp();
      const statsA = await getAs(a, statsUrl("stats", query));
      const exportA = await getAs(a, statsUrl("stats/export", query));
      assert.equal(statsA.statusCode, HTTP_OK);
      assert.equal(exportA.headers["x-row-limit-reached"], "true");
      assert.equal(sqlCalls, 1);
      await close(a);
      assert.ok(await entry(statsKey(query)), "the stats key is written");
      const statsTtl = await redis.pttl(statsKey(query));
      assert.ok(statsTtl > 0 && statsTtl <= FRESH_MS, `stats PTTL ${statsTtl} = the freshness`);

      const b = await tinybirdApp();
      const exportB = await getAs(b, statsUrl("stats/export", query));
      const statsB = await getAs(b, statsUrl("stats", query));
      assert.equal(sqlCalls, 0);
      assert.equal(exportB.body, exportA.body);
      assert.equal(exportB.headers["x-row-limit-reached"], "true");
      assert.deepEqual(statsB.json(), statsA.json());
    });

    test("rows with unicode group values come back unchanged", async () => {
      sqlAnswer = rowsAnswer([{ adapter: "prebid-ü/新闻", count: 1 }]);
      const query = { groupBy: "adapter", limit: 5 };
      const a = await tinybirdApp();
      const rowsA = (await getAs(a, statsUrl("stats", query))).json();
      await close(a);
      const b = await tinybirdApp();
      assert.deepEqual((await getAs(b, statsUrl("stats", query))).json(), rowsA);
      assert.equal(sqlCalls, 0);
    });

    test("an empty result of a range not yet ended is not written: app B reads again", async () => {
      const day = today();
      const query = { from: day, to: day, limit: 7 };
      const a = await tinybirdApp();
      assert.deepEqual((await getAs(a, statsUrl("stats", query))).json(), []);
      assert.deepEqual((await getAs(a, statsUrl("stats", query))).json(), []);
      assert.equal(sqlCalls, 1, "app A: the second ask is served from memory");
      await close(a);
      assert.equal(await entry(statsKey(query)), null, "no key for an empty open result");
      const b = await tinybirdApp();
      assert.deepEqual((await getAs(b, statsUrl("stats", query))).json(), []);
      assert.equal(sqlCalls, 1, "app B asks Tinybird: the first event may have arrived");
    });

    test("an empty result of an ended range is written and served the same way", async () => {
      const past = daysAgo(5);
      const query = { from: past, to: past, limit: 7 };
      const a = await tinybirdApp();
      assert.deepEqual((await getAs(a, statsUrl("stats", query))).json(), []);
      await close(a);
      assert.ok(await entry(statsKey(query)), "the key of a closed empty result is written");
      const b = await tinybirdApp();
      assert.deepEqual((await getAs(b, statsUrl("stats", query))).json(), []);
      assert.equal(sqlCalls, 0, "app B is served from Redis");
    });

    test("rows of a range not yet ended are written, then served for the open freshness", async () => {
      const day = today();
      sqlAnswer = rowsAnswer([{ day, count: 4 }]);
      const query = { from: day, to: day, limit: 8 };
      const a = await tinybirdApp();
      const rowsA = (await getAs(a, statsUrl("stats", query))).json();
      await close(a);
      const stored = await entry(statsKey(query));
      assert.deepEqual(stored?.value, rowsA, "open rows are written");
      const ttl = await redis.pttl(statsKey(query));
      assert.ok(ttl > 0 && ttl <= FRESH_MS, `PTTL ${ttl} stays REDIS_CACHE_FRESH_MS`);

      const b = await tinybirdApp();
      assert.deepEqual((await getAs(b, statsUrl("stats", query))).json(), rowsA);
      assert.equal(sqlCalls, 0, "app B: young open entry served");
      await close(b);

      const at = Date.now() - OPEN_FRESH_MS - 1_000;
      await redis.set(statsKey(query), JSON.stringify({ at, value: rowsA }));
      sqlAnswer = rowsAnswer([{ day, count: 6 }]);
      const c = await tinybirdApp();
      assert.deepEqual((await getAs(c, statsUrl("stats", query))).json(), [{ day, count: 6 }]);
      assert.equal(sqlCalls, 1, "app C: 1 s past the open freshness, read again");
    });
  });

  describe("freshness, seeded by hand", () => {
    test("an entry one second past freshness is loaded again and overwritten", async () => {
      const at = Date.now() - FRESH_MS - 1_000;
      await redis.set(summaryKey(today()), JSON.stringify({ at, value: summaryOf(50) }));
      const b = await tinybirdApp();
      const res = await summary(b);
      assert.equal(sqlCalls, 1);
      assert.equal(res.json().pageViews, 0, "the store's answer, not the old entry");
      await close(b);
      assert.ok(((await entry(summaryKey(today())))?.at ?? 0) > at);
    });

    test("an entry five seconds inside freshness is served without a read", async () => {
      const at = Date.now() - FRESH_MS + 5_000;
      await redis.set(summaryKey(today()), JSON.stringify({ at, value: summaryOf(50) }));
      const b = await tinybirdApp();
      assert.deepEqual((await summary(b)).json(), summaryOf(50));
      assert.equal(sqlCalls, 0);
    });
  });

  describe("stats freshness: open ranges short, ended ranges long", () => {
    const seeded = (day: string, count: number) => [{ day, count }];
    async function seed(query: Record<string, string | number>, at: number, day: string) {
      await redis.set(statsKey(query), JSON.stringify({ at, value: seeded(day, 5) }));
    }
    /** Today, read once per test: the seed, the key and the URL use the same day. */
    let day = today();
    beforeEach(() => {
      day = today();
    });
    const open = (query: Record<string, string | number>) => ({ from: day, to: day, ...query });

    for (const [label, firstDay] of [
      ["from=to=today", (last: string) => last],
      ["a 7-day range ending today", (last: string) => shiftDay(last, -6)],
    ] as const) {
      test(`${label}: an entry past the open freshness is loaded again and overwritten`, async () => {
        const query = { from: firstDay(day), to: day, limit: 11 };
        const at = Date.now() - OPEN_FRESH_MS - MINUTE_MS;
        await seed(query, at, day);
        sqlAnswer = rowsAnswer(seeded(day, 9));
        const app = await tinybirdApp();
        const res = await getAs(app, statsUrl("stats", query));
        assert.deepEqual(res.json(), seeded(day, 9), "the store's rows, not the old entry");
        assert.equal(sqlCalls, 1, "one Tinybird read");
        await close(app);
        const stored = await entry(statsKey(query));
        assert.ok((stored?.at ?? 0) > at, `the key is re-stamped: ${stored?.at} > ${at}`);
        assert.deepEqual(stored?.value, seeded(day, 9), "the key holds the new rows");
      });
    }

    test("an open entry 5 s inside the open freshness is served without a read", async () => {
      const query = open({ limit: 12 });
      await seed(query, Date.now() - OPEN_FRESH_MS + 5_000, day);
      const app = await tinybirdApp();
      assert.deepEqual((await getAs(app, statsUrl("stats", query))).json(), seeded(day, 5));
      assert.equal(sqlCalls, 0);
    });

    test("an ended range keeps the long freshness: 10 min served, 31 min read again", async () => {
      const past = daysAgo(5);
      const query = { from: past, to: past, limit: 13 };
      sqlAnswer = rowsAnswer(seeded(past, 9));
      await seed(query, Date.now() - 10 * MINUTE_MS, past);
      const a = await tinybirdApp();
      assert.deepEqual((await getAs(a, statsUrl("stats", query))).json(), seeded(past, 5));
      assert.equal(sqlCalls, 0, "10 min old, inside 30 min: served");
      await close(a);

      await seed(query, Date.now() - FRESH_MS - MINUTE_MS, past);
      const b = await tinybirdApp();
      assert.deepEqual((await getAs(b, statsUrl("stats", query))).json(), seeded(past, 9));
      assert.equal(sqlCalls, 1, "31 min old: read again");
    });

    test("REDIS_CACHE_FRESH_MS below 5 min clamps the open freshness", async () => {
      const shortFreshMs = MINUTE_MS;
      const query = open({ limit: 17 });
      sqlAnswer = rowsAnswer(seeded(day, 9));
      await seed(query, Date.now() - shortFreshMs / 2, day);
      const a = await tinybirdApp({ REDIS_CACHE_FRESH_MS: String(shortFreshMs) });
      assert.deepEqual((await getAs(a, statsUrl("stats", query))).json(), seeded(day, 5));
      assert.equal(sqlCalls, 0, "30 s old at a 60 s freshness: served");
      await close(a);

      await seed(query, Date.now() - shortFreshMs - 30_000, day);
      const b = await tinybirdApp({ REDIS_CACHE_FRESH_MS: String(shortFreshMs) });
      assert.deepEqual((await getAs(b, statsUrl("stats", query))).json(), seeded(day, 9));
      assert.equal(sqlCalls, 1, "90 s old: past the clamped freshness, read again");
    });

    test("/stats/export follows the same policy: an old open entry is read again", async () => {
      const query = open({ limit: 14 });
      await seed(query, Date.now() - OPEN_FRESH_MS - MINUTE_MS, day);
      sqlAnswer = rowsAnswer(seeded(day, 9));
      const app = await tinybirdApp();
      const csv = await getAs(app, statsUrl("stats/export", query));
      assert.equal(csv.statusCode, HTTP_OK);
      assert.equal(csv.body, `\ufeffday,count\r\n${day},9`, "the store's rows in the CSV");
      assert.equal(sqlCalls, 1);
    });

    test("an open entry stamped 4 s ahead (another instance's clock) is served", async () => {
      const query = open({ limit: 15 });
      await seed(query, Date.now() + 4_000, day);
      const app = await tinybirdApp();
      assert.deepEqual((await getAs(app, statsUrl("stats", query))).json(), seeded(day, 5));
      assert.equal(sqlCalls, 0, "inside REDIS_MAX_CLOCK_SKEW_MS: valid and fresh");
    });

    test("a stale open entry and a failed read: 503, the entry is not overwritten", async () => {
      const query = open({ limit: 16 });
      const at = Date.now() - OPEN_FRESH_MS - MINUTE_MS;
      await seed(query, at, day);
      sqlAnswer = OUTAGE;
      const app = await tinybirdApp();
      assert.equal(
        (await getAs(app, statsUrl("stats", query))).statusCode,
        HTTP_UNAVAILABLE,
        "stats have no stale fallback",
      );
      await close(app);
      assert.equal((await entry(statsKey(query)))?.at, at, "the old entry stays as it was");
    });

    test("/summary for today keeps the long freshness: a 10 min entry is served", async () => {
      await redis.set(
        summaryKey(day),
        JSON.stringify({ at: Date.now() - 10 * MINUTE_MS, value: summaryOf(50) }),
      );
      const app = await tinybirdApp();
      assert.deepEqual((await summary(app)).json(), summaryOf(50));
      assert.equal(sqlCalls, 0, "the summary gets no open policy");
    });
  });

  test("10 parallel requests on a cold app: 1 Tinybird read, 1 GET and 1 SET", async () => {
    const app = await tinybirdApp();
    const before = await getSetCalls();
    const answers = await Promise.all(Array.from({ length: 10 }, () => summary(app)));
    assert.ok(answers.every((res) => res.statusCode === HTTP_OK));
    await close(app);
    const after = await getSetCalls();
    assert.equal(sqlCalls, 1);
    assert.deepEqual(
      { get: after.get - before.get, set: after.set - before.set },
      { get: 1, set: 1 },
    );
  });

  describe("failures", () => {
    test("a failed /stats read is a 503 and nothing is written", async () => {
      sqlAnswer = OUTAGE;
      const app = await tinybirdApp();
      assert.equal(
        (await getAs(app, statsUrl("stats", { limit: 9 }))).statusCode,
        HTTP_UNAVAILABLE,
      );
      await close(app);
      assert.deepEqual(await redis.keys(`${NS_PREFIX}*`), []);
    });

    test("a failed /summary after a restart serves today's kept entry, warned once", async () => {
      const kept = { at: Date.now() - FRESH_MS - 60_000, value: summaryOf(42) };
      await redis.set(summaryKey(today()), JSON.stringify(kept));
      sqlAnswer = OUTAGE;
      const app = await tinybirdApp();
      const warnings: string[] = [];
      const errors: string[] = [];
      const warn = app.log.warn.bind(app.log);
      app.log.warn = ((obj: unknown, msg?: string) => {
        warnings.push(typeof obj === "string" ? obj : (msg ?? ""));
        return warn(obj as object, msg);
      }) as typeof app.log.warn;
      const error = app.log.error.bind(app.log);
      app.log.error = ((obj: unknown, msg?: string) => {
        errors.push(typeof obj === "string" ? obj : (msg ?? ""));
        return error(obj as object, msg);
      }) as typeof app.log.error;

      const callsBefore = await getSetCalls();
      for (let i = 0; i < 2; i += 1) {
        const res = await summary(app);
        assert.equal(res.statusCode, HTTP_OK);
        assert.deepEqual(res.json(), summaryOf(42));
      }
      const callsAfter = await getSetCalls();
      assert.equal(sqlCalls, 1, "the failure is kept by the memory cache");
      assert.equal(
        callsAfter.get - callsBefore.get,
        1,
        "the fallback reuses the read-through's GET",
      );
      const stale = warnings.filter((m) => m.includes("serving today's last good one"));
      assert.equal(stale.length, 1);
      // As with the memory fallback: served, so the route logs no failure of its own
      assert.equal(
        [...warnings, ...errors].filter((m) => m === "analytics: summary failed").length,
        0,
      );
    });

    test("only yesterday's summary in Redis: a failed read is a 503 as today", async () => {
      const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
      const old = summaryWindow(new Date(Date.now() - 86_400_000));
      await redis.set(
        summaryKey(yesterday),
        JSON.stringify({
          at: Date.now() - FRESH_MS,
          value: { from: old.fromDay, to: old.toDay, pageViews: 1, auctions: 1, bids: 1, wins: 1 },
        }),
      );
      sqlAnswer = OUTAGE;
      const app = await tinybirdApp();
      assert.equal((await summary(app)).statusCode, HTTP_UNAVAILABLE);
    });
  });

  describe("bad entries are a miss: the store answers and the key is overwritten", () => {
    const w = () => window();
    const summaryCases: ReadonlyArray<readonly [string, () => string]> = [
      ["not JSON", () => "not json"],
      ["a wrong shape", () => JSON.stringify({ from: 1 })],
      ["at as a string", () => JSON.stringify({ at: "x", value: summaryOf(5) })],
      [
        "yesterday's window under today's key",
        () => {
          const old = summaryWindow(new Date(Date.now() - 86_400_000));
          return JSON.stringify({
            at: Date.now(),
            value: { ...summaryOf(5), from: old.fromDay, to: old.toDay },
          });
        },
      ],
      [
        "an extra field",
        () => JSON.stringify({ at: Date.now(), value: { ...summaryOf(5), extra: 1 } }),
      ],
    ];
    for (const [name, raw] of summaryCases) {
      test(`/summary: ${name}`, async () => {
        await redis.set(summaryKey(today()), raw());
        const app = await tinybirdApp();
        const res = await summary(app);
        assert.equal(res.statusCode, HTTP_OK);
        assert.equal(res.json().to, w().toDay);
        assert.equal(sqlCalls, 1);
        await close(app);
        assert.deepEqual((await entry(summaryKey(today())))?.value, res.json());
      });
    }

    const query = { groupBy: "event", limit: 2 };
    const statsCases: ReadonlyArray<readonly [string, unknown]> = [
      ["an extra column", [{ event: "auctionInit", count: 1, extra: 1 }]],
      ["a missing column", [{ event: "auctionInit" }]],
      ["more rows than the limit", Array.from({ length: 3 }, () => ({ event: "x", count: 1 }))],
      ["an object cell", [{ event: { $gt: "" }, count: 1 }]],
    ];
    for (const [name, value] of statsCases) {
      test(`/stats: ${name}`, async () => {
        await redis.set(statsKey(query), JSON.stringify({ at: Date.now(), value }));
        sqlAnswer = rowsAnswer([{ event: "auctionInit", count: 120 }]);
        const app = await tinybirdApp();
        const res = await getAs(app, statsUrl("stats", query));
        assert.deepEqual(res.json(), [{ event: "auctionInit", count: 120 }]);
        assert.equal(sqlCalls, 1);
        await close(app);
        assert.deepEqual((await entry(statsKey(query)))?.value, res.json());
      });
    }
  });

  describe("when Redis is not used", () => {
    for (const [label, env] of [
      ["the MongoDB store", { ANALYTICS_STORE: "mongo" }],
      ["REDIS_CACHE_FRESH_MS=0", { REDIS_CACHE_FRESH_MS: "0" }],
    ] as const) {
      test(`${label}: the analytics routes send no GET and no SET`, async () => {
        const app = await tinybirdApp(env);
        const before = await getSetCalls();
        assert.equal((await summary(app)).statusCode, HTTP_OK);
        assert.equal((await getAs(app, statsUrl("stats", { limit: 3 }))).statusCode, HTTP_OK);
        await close(app);
        const after = await getSetCalls();
        assert.deepEqual(after, before);
      });
    }

    test("a Redis that accepts and never replies: the routes still answer from the store", async () => {
      const sockets = new Set<Socket>();
      const silent = createServer((socket) => sockets.add(socket));
      silent.listen(0, "127.0.0.1");
      await once(silent, "listening");
      const address = silent.address();
      const port = typeof address === "object" && address ? address.port : 0;
      try {
        // No password: the client is ready at once, then every command waits for a reply
        const app = await tinybirdApp({ REDIS_URL: `redis://127.0.0.1:${port}` });
        assert.equal(app.redis?.status, "ready");
        const started = Date.now();
        assert.equal((await summary(app)).statusCode, HTTP_OK);
        assert.equal((await getAs(app, statsUrl("stats", { limit: 6 }))).statusCode, HTTP_OK);
        assert.ok(Date.now() - started < SILENT_GUARD_MS, "the command timeout ends the wait");
        assert.equal(sqlCalls, 2);
        await close(app);
      } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => silent.close(() => resolve()));
      }
    });

    test("Redis down: all three routes answer from the store as without Redis", async () => {
      const app = await tinybirdApp({ REDIS_URL: "redis://127.0.0.1:1" });
      assert.equal((await summary(app)).statusCode, HTTP_OK);
      sqlAnswer = rowsAnswer([{ day: today(), count: 2 }]);
      assert.deepEqual((await getAs(app, statsUrl("stats", { limit: 4 }))).json(), [
        { day: today(), count: 2 },
      ]);
      const csv = await getAs(app, statsUrl("stats/export", { limit: 4 }));
      assert.equal(csv.statusCode, HTTP_OK);
      assert.equal(csv.body, `﻿day,count\r\n${today()},2`);
    });
  });
});
