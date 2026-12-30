import { strict as assert } from "node:assert";
import { after, afterEach, before, beforeEach, describe, type TestContext, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import client from "prom-client";
import { makeLogger } from "../src/app.js";
import { STATS_CACHE_MAX_KEYS, TINYBIRD_MIN_SUMMARY_CACHE_MS } from "../src/config/analytics.js";
import { createReadBudget } from "../src/modules/analytics/read-budget.js";
import { pickStore } from "../src/modules/analytics/routes.js";
import { createReporter, toRow } from "../src/modules/analytics/service.js";
import { type AnalyticsStore, tinybirdStore } from "../src/modules/analytics/store.js";
import { closeTestApp, createTestAppWithEnv, throughRender } from "./setup.js";

/**
 * The analytics routes on `ANALYTICS_STORE=tinybird`, with `fetch` stubbed: no test calls the
 * real Tinybird. Each Tinybird read counts against a daily limit, so these check that the caches,
 * the read shares and the `/stats` limit keep reads down.
 */
const SQL_HOST = "clickhouse.tinybird.test";
const API_HOST = "api.tinybird.test";
const TINYBIRD_ENV = {
  ANALYTICS_STORE: "tinybird",
  TINYBIRD_API_URL: `https://${API_HOST}`,
  TINYBIRD_SQL_URL: `https://${SQL_HOST}`,
  TINYBIRD_APPEND_TOKEN: "test-append-token",
  TINYBIRD_READ_TOKEN: "test-read-token",
  // The start-up storage check refuses the default 600/min on Tinybird
  ANALYTICS_GLOBAL_EVENTS_PER_MINUTE: "200",
  ANALYTICS_SUMMARY_CACHE_MS: "0",
};
const HTTP_OK = 200;
const HTTP_SERVER_ERROR = 500;
const HTTP_TOO_MANY = 429;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;

type Answer = () => Response;
const EMPTY_RESULT: Answer = () => new Response("", { status: HTTP_OK });

const realFetch = globalThis.fetch;
const WRITE_FAILED: Answer = () => new Response("", { status: HTTP_SERVER_ERROR });
const ONE_ROW_STORED: Answer = () =>
  new Response(JSON.stringify({ successful_rows: 1, quarantined_rows: 0 }), { status: 202 });
let sqlCalls = 0;
let fetchCalls = 0;
let sqlAnswer: Answer = EMPTY_RESULT;
let writeAnswer: Answer = WRITE_FAILED;

/** Counts calls; anything that is not a Tinybird host is refused, so no test reaches a network. */
const stubFetch: typeof fetch = async (input) => {
  fetchCalls += 1;
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === API_HOST) return writeAnswer();
  if (url.hostname !== SQL_HOST) throw new Error(`unexpected fetch to ${url.hostname}`);
  sqlCalls += 1;
  return sqlAnswer();
};

/** An app on Tinybird; the store takes `fetch` when it is built, so the stub goes in first. */
async function tinybirdApp(env: Record<string, string> = {}): Promise<FastifyInstance> {
  globalThis.fetch = stubFetch;
  sqlCalls = 0;
  fetchCalls = 0;
  sqlAnswer = EMPTY_RESULT;
  writeAnswer = WRITE_FAILED;
  return createTestAppWithEnv({ ...TINYBIRD_ENV, ...env });
}

async function closeTinybirdApp(app: FastifyInstance): Promise<void> {
  await closeTestApp(app);
  globalThis.fetch = realFetch;
}

const today = () => new Date().toISOString().slice(0, 10);
const statsUrl = (limit: number) =>
  `/api/analytics/stats?from=${today()}&to=${today()}&limit=${limit}`;

async function signIn(app: FastifyInstance, email: string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, password: "password-123" },
  });
  return `token=${res.cookies.find((c) => c.name === "token")?.value ?? ""}`;
}

function getAs(app: FastifyInstance, cookie: string, url: string, ip = "198.51.100.20") {
  return app.inject({ method: "GET", url, headers: { cookie }, remoteAddress: ip });
}

describe("/stats on Tinybird: cache and read share", () => {
  let app: FastifyInstance;
  let cookie: string;
  before(async () => {
    app = await tinybirdApp({ TINYBIRD_DAILY_STATS_READS: "2" });
    cookie = await signIn(app, `tb-stats-${Date.now()}@example.com`);
  });
  after(async () => closeTinybirdApp(app));

  test("the same query twice within the cache time reads Tinybird once", async () => {
    assert.equal((await getAs(app, cookie, statsUrl(10))).statusCode, HTTP_OK);
    assert.equal((await getAs(app, cookie, statsUrl(10))).statusCode, HTTP_OK);
    assert.equal(sqlCalls, 1);
  });

  test("a spent stats share is a 503 and does not touch the summary share", async () => {
    // Each address may use one of the two reads, so the third address meets the spent total
    assert.equal((await getAs(app, cookie, statsUrl(11), "198.51.100.21")).statusCode, HTTP_OK);
    const spent = await getAs(app, cookie, statsUrl(12), "198.51.100.22");
    assert.equal(spent.statusCode, 503);
    // The error handler sends no 5xx text: nothing about budgets or Tinybird
    assert.deepEqual(spent.json(), { error: "Service Unavailable", statusCode: 503 });
    assert.equal(sqlCalls, 2, "a refused read never reaches Tinybird");
    const summary = await app.inject({ method: "GET", url: "/api/analytics/summary" });
    assert.equal(summary.statusCode, HTTP_OK);
    assert.equal(sqlCalls, 3);
  });
});

describe("/stats on Tinybird: one address's share of the day", () => {
  const SPENT = "198.51.100.40";
  const FRESH = "198.51.100.41";
  let app: FastifyInstance;
  let cookie: string;
  before(async () => {
    // A third for one address: 2 reads
    app = await tinybirdApp({ TINYBIRD_DAILY_STATS_READS: "6" });
    cookie = await signIn(app, `tb-client-${Date.now()}@example.com`);
  });
  after(async () => closeTinybirdApp(app));

  test("/stats and the export spend one share; cached views and other addresses go on", async () => {
    assert.equal((await getAs(app, cookie, statsUrl(20), SPENT)).statusCode, HTTP_OK);
    assert.equal((await getAs(app, cookie, exportUrl(21), SPENT)).statusCode, HTTP_OK);
    const refused = await getAs(app, cookie, statsUrl(22), SPENT);
    assert.equal(refused.statusCode, 503);
    assert.deepEqual(refused.json(), { error: "Service Unavailable", statusCode: 503 });
    assert.equal((await getAs(app, cookie, exportUrl(23), SPENT)).statusCode, 503);
    assert.equal(sqlCalls, 2, "a refused read never reaches Tinybird");
    assert.equal((await getAs(app, cookie, statsUrl(20), SPENT)).statusCode, HTTP_OK, "cached");
    assert.equal((await getAs(app, cookie, statsUrl(22), FRESH)).statusCode, HTTP_OK);
    assert.equal(sqlCalls, 3);
    assert.equal((await getAs(app, cookie, statsUrl(20), FRESH)).statusCode, HTTP_OK);
    assert.equal(sqlCalls, 3, "a view one address has read is cached for every address");
  });

  test("the same view at the same moment: the refusal of one address is not another's", async () => {
    const [refused, served] = await Promise.all([
      getAs(app, cookie, statsUrl(24), SPENT),
      getAs(app, cookie, statsUrl(24), FRESH),
    ]);
    assert.equal(refused.statusCode, 503);
    assert.equal(served.statusCode, HTTP_OK);
  });
});

describe("/stats on Tinybird: the share behind the proxy", () => {
  let app: FastifyInstance;
  let cookie: string;
  before(async () => {
    // A third for one address: 1 read
    app = await tinybirdApp({ TINYBIRD_DAILY_STATS_READS: "5" });
    cookie = await signIn(app, `tb-proxy-${Date.now()}@example.com`);
  });
  after(async () => closeTinybirdApp(app));

  test("it belongs to the visitor, not to the proxy every request comes from", async () => {
    const statusFor = async (visitor: string, url: string) => {
      const { headers, remoteAddress } = throughRender(visitor);
      const res = await app.inject({ url, remoteAddress, headers: { ...headers, cookie } });
      return res.statusCode;
    };
    assert.equal(await statusFor("8.8.8.8", statsUrl(50)), HTTP_OK);
    assert.equal(await statusFor("8.8.8.8", statsUrl(51)), 503);
    assert.equal(await statusFor("9.9.9.9", statsUrl(52)), HTTP_OK);
    assert.equal(await statusFor("8.8.8.8", exportUrl(53)), 503);
  });
});

describe("/stats on Tinybird: a page past the end", () => {
  let app: FastifyInstance;
  let cookie: string;
  const pageUrl = (page: number) =>
    `/api/analytics/stats?from=${today()}&to=${today()}&page=${page}`;
  before(async () => {
    // A third for one address: 4 reads
    app = await tinybirdApp({ TINYBIRD_DAILY_STATS_READS: "12" });
    cookie = await signIn(app, `tb-page-${Date.now()}@example.com`);
  });
  after(async () => closeTinybirdApp(app));

  test("costs two reads; a cached totals read is reused; a 503 when only one read fits", async () => {
    const past = await getAs(app, cookie, pageUrl(5));
    assert.equal(past.statusCode, HTTP_OK);
    assert.deepEqual(past.json(), {
      rows: [],
      page: 5,
      pageSize: 100,
      totalRows: 0,
      totals: { count: 0 },
    });
    assert.equal(sqlCalls, 2, "the empty page and the totals read");

    // Same filters: the totals read (page 1, one row) is already cached
    assert.equal((await getAs(app, cookie, pageUrl(6))).statusCode, HTTP_OK);
    assert.equal(sqlCalls, 3, "only the page itself is read");

    // Other filters, one read left: the page fits, its totals read does not
    const spent = await getAs(app, cookie, `${pageUrl(7)}&adapter=ix`);
    assert.equal(spent.statusCode, 503);
    assert.equal(sqlCalls, 4, "the totals read is refused by the share before it is sent");
  });
});

describe("/stats on Tinybird: a failed read is kept", () => {
  let app: FastifyInstance;
  let cookie: string;
  before(async () => {
    app = await tinybirdApp();
    cookie = await signIn(app, `tb-fail-${Date.now()}@example.com`);
  });
  after(async () => closeTinybirdApp(app));

  for (const [label, status] of [
    ["an outage (HTTP 500)", HTTP_SERVER_ERROR],
    ["Tinybird's own 429", HTTP_TOO_MANY],
  ] as const) {
    test(`${label} is a 503, and the same query within a minute does not read again`, async () => {
      sqlCalls = 0;
      sqlAnswer = () => new Response("", { status });
      const url = statsUrl(status);
      assert.equal((await getAs(app, cookie, url)).statusCode, 503);
      assert.equal((await getAs(app, cookie, url)).statusCode, 503);
      assert.equal(sqlCalls, 1);
    });
  }

  /**
   * The level each `/stats` failure was logged at; the request logger is a child of `app.log`.
   * `limit` makes the query new, so no failure kept by an earlier test answers it.
   */
  async function statsLogLevels(t: TestContext, status: number, limit: number): Promise<string[]> {
    const levels: string[] = [];
    const logAt = (level: string) => (_obj: unknown, msg?: string) => {
      if (msg === "analytics: stats unavailable") levels.push(level);
    };
    const child = app.log.child({});
    t.mock.method(child, "warn", logAt("warn"));
    t.mock.method(child, "error", logAt("error"));
    t.mock.method(app.log, "child", () => child);
    sqlAnswer = () => new Response("", { status });
    assert.equal((await getAs(app, cookie, statsUrl(limit))).statusCode, 503);
    return levels;
  }

  test("an outage on /stats is logged as a warning", async (t) => {
    assert.deepEqual(await statsLogLevels(t, HTTP_SERVER_ERROR, 21), ["warn"]);
  });

  test("a refused read token on /stats is logged as an error", async (t) => {
    assert.deepEqual(await statsLogLevels(t, HTTP_UNAUTHORIZED, 22), ["error"]);
    assert.deepEqual(await statsLogLevels(t, HTTP_FORBIDDEN, 23), ["error"]);
  });

  test("the first and last days ClickHouse can hold are accepted", async () => {
    sqlAnswer = EMPTY_RESULT;
    for (const range of ["from=1970-01-01&to=1970-01-01", "from=2106-02-06&to=2106-02-06"]) {
      assert.equal((await getAs(app, cookie, `/api/analytics/stats?${range}`)).statusCode, 200);
    }
  });

  test("a date ClickHouse cannot hold is a 400 and spends no read", async () => {
    sqlCalls = 0;
    const ranges = [
      "from=0000-01-01&to=0000-01-02",
      "from=1969-12-31&to=1970-01-01",
      "from=2106-02-06&to=2106-02-07",
    ];
    for (const range of ranges) {
      const res = await getAs(app, cookie, `/api/analytics/stats?${range}`);
      assert.equal(res.statusCode, 400, range);
    }
    assert.equal(sqlCalls, 0);
  });

  test("an unknown group or metric key is a 400 and spends no read", async () => {
    sqlCalls = 0;
    for (const keys of ["groupBy=foo", "metrics=bar", "groupBy=event&metrics=Count"]) {
      const res = await getAs(
        app,
        cookie,
        `/api/analytics/stats?from=${today()}&to=${today()}&${keys}`,
      );
      assert.equal(res.statusCode, 400, keys);
    }
    assert.equal(sqlCalls, 0);
  });
});

describe("/stats and /stats/export on Tinybird: unknown query keys", () => {
  const UNKNOWN_KEY = "Unknown query parameter";
  let app: FastifyInstance;
  let cookie: string;
  before(async () => {
    app = await tinybirdApp({ ANALYTICS_STATS_RATE_LIMIT_MAX: "100" });
    cookie = await signIn(app, `tb-keys-${Date.now()}@example.com`);
  });
  beforeEach(() => {
    sqlCalls = 0;
  });
  after(async () => closeTinybirdApp(app));

  const range = () => `from=${today()}&to=${today()}`;
  // Own keys of `Object.prototype` too: a check with `in` would let them through
  const UNKNOWN = ["foo=1", "offset=1", "constructor=1", "toString=1", "__proto__=1"];
  for (const path of ["/api/analytics/stats", "/api/analytics/stats/export"]) {
    for (const key of UNKNOWN) {
      test(`${path} with ${key} is a 400 that names no input and spends no read`, async () => {
        const res = await getAs(app, cookie, `${path}?${range()}&${key}`);
        assert.equal(res.statusCode, 400, res.body);
        assert.deepEqual(res.json(), { error: UNKNOWN_KEY, statusCode: 400 });
        assert.equal(sqlCalls, 0);
      });
    }
  }

  test("the export refuses a paging key: page=1 is a 400", async () => {
    const res = await getAs(app, cookie, `/api/analytics/stats/export?${range()}&page=1`);
    assert.deepEqual(res.json(), { error: UNKNOWN_KEY, statusCode: 400 });
    assert.equal(sqlCalls, 0);
  });

  test("a guest with an unknown key is a 401: the session is checked first", async () => {
    const res = await app.inject({ method: "GET", url: `/api/analytics/stats?${range()}&foo=1` });
    assert.equal(res.statusCode, HTTP_UNAUTHORIZED);
  });

  test("/stats refuses the export's format=csv", async () => {
    const res = await getAs(app, cookie, `/api/analytics/stats?${range()}&format=csv`);
    assert.deepEqual(res.json(), { error: UNKNOWN_KEY, statusCode: 400 });
  });

  test("control: every known key, as the dashboard sends them, is a 200 on both routes", async () => {
    const keys = `${range()}&groupBy=day%2Cevent&metrics=count%2Cwins&limit=100`;
    assert.equal((await getAs(app, cookie, `/api/analytics/stats?${keys}`)).statusCode, HTTP_OK);
    const exported = await getAs(app, cookie, `/api/analytics/stats/export?${keys}&format=csv`);
    assert.equal(exported.statusCode, HTTP_OK, exported.body);
  });
});

describe("/stats on Tinybird: per-client limit", () => {
  const LIMIT = 3;
  let app: FastifyInstance;
  let cookie: string;
  before(async () => {
    app = await tinybirdApp({ ANALYTICS_STATS_RATE_LIMIT_MAX: String(LIMIT) });
    cookie = await signIn(app, `tb-limit-${Date.now()}@example.com`);
  });
  after(async () => closeTinybirdApp(app));

  test(`request ${LIMIT + 1} in a minute from one client is a 429`, async () => {
    const ip = "198.51.100.21";
    for (let i = 0; i < LIMIT; i++) {
      assert.equal((await getAs(app, cookie, statsUrl(10), ip)).statusCode, HTTP_OK);
    }
    assert.equal((await getAs(app, cookie, statsUrl(10), ip)).statusCode, 429);
  });
});

describe("/stats on Tinybird: refused reads are not kept", () => {
  let app: FastifyInstance;
  let cookie: string;
  before(async () => {
    app = await tinybirdApp({
      TINYBIRD_DAILY_STATS_READS: "1",
      ANALYTICS_STATS_RATE_LIMIT_MAX: "1000",
    });
    cookie = await signIn(app, `tb-refused-${Date.now()}@example.com`);
  });
  after(async () => closeTinybirdApp(app));

  test(`${STATS_CACHE_MAX_KEYS} refused queries do not push a good result out of the cache`, async () => {
    assert.equal((await getAs(app, cookie, statsUrl(1))).statusCode, HTTP_OK);
    for (let i = 0; i < STATS_CACHE_MAX_KEYS; i++) {
      assert.equal((await getAs(app, cookie, statsUrl(2 + i))).statusCode, 503);
    }
    assert.equal((await getAs(app, cookie, statsUrl(1))).statusCode, HTTP_OK);
    assert.equal(sqlCalls, 1);
  });
});

describe("/stats on MongoDB", () => {
  let app: FastifyInstance;
  let cookie: string;
  before(async () => {
    app = await createTestAppWithEnv({ ANALYTICS_STATS_RATE_LIMIT_MAX: "1" });
    cookie = await signIn(app, `mongo-limit-${Date.now()}@example.com`);
  });
  after(async () => closeTestApp(app));

  test("the Tinybird per-client limit does not apply", async () => {
    const ip = "198.51.100.22";
    for (let i = 0; i < 3; i++) {
      assert.equal((await getAs(app, cookie, statsUrl(10 + i), ip)).statusCode, HTTP_OK);
    }
  });
});

describe("/summary on Tinybird", () => {
  let opened: FastifyInstance | undefined;
  afterEach(async () => {
    if (opened) await closeTinybirdApp(opened);
    opened = undefined;
  });
  /** Each test starts its own app; `afterEach` closes it even when an assertion fails. */
  const open = async (env: Record<string, string> = {}) => {
    opened = await tinybirdApp(env);
    return opened;
  };

  test(`the cache time is at least ${TINYBIRD_MIN_SUMMARY_CACHE_MS / 60_000} min even when set to 0`, async () => {
    const app = await open();
    for (let i = 0; i < 3; i++) {
      const res = await app.inject({ method: "GET", url: "/api/analytics/summary" });
      assert.equal(res.statusCode, HTTP_OK);
    }
    assert.equal(sqlCalls, 1);
  });

  test("with no summary yet and the summary share spent it is a 503", async () => {
    const app = await open({ TINYBIRD_DAILY_SUMMARY_READS: "0" });
    const res = await app.inject({ method: "GET", url: "/api/analytics/summary" });
    assert.equal(res.statusCode, 503);
    assert.equal(sqlCalls, 0);
  });

  test("a spent summary share is logged as a warning, not an error", async (t) => {
    const app = await open({ TINYBIRD_DAILY_SUMMARY_READS: "0" });
    const warn = t.mock.method(app.log, "warn");
    const error = t.mock.method(app.log, "error");
    const res = await app.inject({ method: "GET", url: "/api/analytics/summary" });
    assert.equal(res.statusCode, 503);
    assert.equal(error.mock.callCount(), 0);
    assert.ok(warn.mock.calls.some((c) => c.arguments[1] === "analytics: summary failed"));
  });

  test("a refused read token on the summary is logged as an error", async (t) => {
    const app = await open();
    sqlAnswer = () => new Response("", { status: HTTP_UNAUTHORIZED });
    const error = t.mock.method(app.log, "error");
    const res = await app.inject({ method: "GET", url: "/api/analytics/summary" });
    assert.equal(res.statusCode, 503);
    assert.ok(error.mock.calls.some((c) => c.arguments[1] === "analytics: summary failed"));
  });
});

describe("/health on Tinybird", () => {
  let app: FastifyInstance;
  before(async () => {
    app = await tinybirdApp();
  });
  after(async () => closeTinybirdApp(app));

  type Health = { status: string; checks: Record<string, { ok: boolean }> };
  const health = async () => (await app.inject({ method: "GET", url: "/health" })).json<Health>();
  const writeOneEvent = async () => {
    app.analyticsReporter.enqueue([toRow({ event: "pageLoad" })]);
    await app.analyticsReporter.flush();
  };

  test("100 health checks never call Tinybird, and no write yet is ok", async () => {
    for (let i = 0; i < 100; i++) {
      const body = await health();
      assert.equal(body.checks.tinybird?.ok, true);
      assert.equal(body.status, "ok");
    }
    assert.equal(fetchCalls, 0);
  });

  test("a failed write marks Tinybird down until the next write succeeds", async () => {
    writeAnswer = WRITE_FAILED;
    await writeOneEvent();
    const down = await health();
    assert.equal(down.checks.tinybird?.ok, false);
    assert.equal(down.status, "degraded");
    writeAnswer = ONE_ROW_STORED;
    await writeOneEvent();
    assert.equal((await health()).checks.tinybird?.ok, true);
  });
});

describe("/metrics on Tinybird", () => {
  let app: FastifyInstance;
  let cookie: string;
  before(async () => {
    app = await tinybirdApp();
    cookie = await signIn(app, `tb-metrics-${Date.now()}@example.com`);
  });
  after(async () => closeTinybirdApp(app));

  test("the read budget gauge counts today's reads per share", async () => {
    assert.equal((await getAs(app, cookie, statsUrl(10))).statusCode, HTTP_OK);
    const text =
      (await app.metrics?.register.getSingleMetricAsString("analytics_read_budget_used")) ?? "";
    assert.match(text, /analytics_read_budget_used\{share="stats"\} 1\b/);
    assert.match(text, /analytics_read_budget_used\{share="summary"\} 0\b/);
  });
});

describe("a failed Tinybird write in the logs", () => {
  const TOKEN = "append-token-that-must-not-be-logged";

  async function loggedFailure(answer: typeof fetch): Promise<string[]> {
    const lines: string[] = [];
    const logged = Fastify({
      logger: {
        ...makeLogger(false),
        level: "info",
        stream: { write: (line: string) => void lines.push(line) },
      },
    });
    const store = tinybirdStore(
      {
        apiUrl: `https://${API_HOST}`,
        sqlUrl: `https://${SQL_HOST}`,
        datasource: "analytics_events",
        appendToken: TOKEN,
        readToken: "read-token",
      },
      createReadBudget({ summary: 1, stats: 1 }),
      answer,
    );
    const reporter = createReporter(logged, store, { batchSize: 10, flushMs: 1_000 });
    reporter.enqueue([toRow({ event: "pageLoad" })]);
    await reporter.flush();
    await logged.close();
    return lines;
  }

  const assertNoToken = (lines: string[]) => {
    assert.ok(lines.some((line) => line.includes("analytics insert failed")));
    for (const line of lines) assert.ok(!line.includes(TOKEN), line);
  };

  test("a non-2xx answer whose body echoes the token", async () => {
    assertNoToken(
      await loggedFailure(
        async () => new Response(`bad token ${TOKEN}`, { status: HTTP_FORBIDDEN }),
      ),
    );
  });

  test("a rejected fetch whose error and cause hold the token", async () => {
    assertNoToken(
      await loggedFailure(async () => {
        throw new Error(`connect failed, Authorization: Bearer ${TOKEN}`, {
          cause: new Error(TOKEN),
        });
      }),
    );
  });
});

describe("reporter batches", () => {
  test("a buffer larger than one batch is written in batches", async () => {
    const sizes: number[] = [];
    const quiet = Fastify();
    const store = {
      name: "mongo",
      insert: async (rows: unknown[]) => {
        sizes.push(rows.length);
      },
      stats: async () => [],
    } satisfies AnalyticsStore;
    const reporter = createReporter(quiet, store, { batchSize: 2, flushMs: 60_000 });
    reporter.enqueue(Array.from({ length: 5 }, () => toRow({ event: "pageLoad" })));
    await reporter.flush();
    await quiet.close();
    assert.deepEqual(sizes, [2, 2, 1]);
  });

  /** A reporter over a store whose insert answers by call number (1-based). */
  function reporterOver(
    insert: (call: number, rows: number) => Promise<void>,
    onWrite?: (ok: boolean) => void,
  ) {
    const calls: number[] = [];
    const writes: boolean[] = [];
    const quiet = Fastify();
    const register = new client.Registry();
    const counter = (name: string, label: string) =>
      new client.Counter({ name, help: name, registers: [register], labelNames: [label] });
    quiet.decorate("metrics", {
      register,
      ingestCounter: counter("ingest_test_total", "source"),
      droppedCounter: counter("dropped_test_total", "reason"),
      impressionSkipCounter: counter("impression_skip_test_total", "reason"),
    });
    const store = {
      name: "mongo",
      insert: async (rows: unknown[]) => {
        calls.push(rows.length);
        await insert(calls.length, rows.length);
      },
      stats: async () => [],
    } satisfies AnalyticsStore;
    const reporter = createReporter(quiet, store, {
      batchSize: 2,
      flushMs: 60_000,
      onWrite: (ok) => {
        writes.push(ok);
        onWrite?.(ok);
      },
    });
    const droppedOnWrite = async () =>
      (await register.getSingleMetric("dropped_test_total")?.get())?.values.find(
        (v) => v.labels.reason === "write_failed",
      )?.value ?? 0;
    return { reporter, calls, writes, droppedOnWrite, close: () => quiet.close() };
  }
  const rowsOf = (n: number) => Array.from({ length: n }, () => toRow({ event: "pageLoad" }));

  test("after a failed batch the rest of the buffer is dropped, not sent", async () => {
    const r = reporterOver(async (call) => {
      if (call === 2) throw new Error("down");
    });
    r.reporter.enqueue(rowsOf(7));
    await r.reporter.flush();
    assert.deepEqual(r.calls, [2, 2]);
    assert.deepEqual(r.writes, [true, false]);
    // The failed batch (2) and the rest (3): every lost row is counted
    assert.equal(await r.droppedOnWrite(), 5);
    await r.close();
  });

  test("a failed first batch counts the whole buffer as dropped", async () => {
    const r = reporterOver(async () => {
      throw new Error("down");
    });
    r.reporter.enqueue(rowsOf(7));
    await r.reporter.flush();
    assert.deepEqual(r.calls, [2]);
    assert.equal(await r.droppedOnWrite(), 7);
    await r.close();
  });

  test("a callback that throws does not stop later flushes", async () => {
    const r = reporterOver(
      async () => {},
      () => {
        throw new Error("callback broke");
      },
    );
    r.reporter.enqueue(rowsOf(5));
    await r.reporter.flush();
    r.reporter.enqueue(rowsOf(1));
    await r.reporter.flush();
    // Every batch of the first flush is still written
    assert.deepEqual(r.calls, [2, 2, 1, 1]);
    assert.equal(await r.droppedOnWrite(), 0, "stored rows are not reported as dropped");
    await r.close();
  });

  test("a flush returns only after every write started before it has finished", async () => {
    let finished = 0;
    const r = reporterOver(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      finished += 1;
    });
    r.reporter.enqueue(rowsOf(1));
    const first = r.reporter.flush();
    r.reporter.enqueue(rowsOf(1));
    const waiters = [r.reporter.flush(), r.reporter.flush()];
    // The last waiter resumes after another one took the new rows: it must wait for that write
    await waiters[1];
    assert.equal(finished, 2);
    await Promise.all([first, ...waiters]);
    await r.close();
  });

  test("rows enqueued during a write are written once, never by two inserts at a time", async () => {
    let running = 0;
    let most = 0;
    const r = reporterOver(async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      running -= 1;
    });
    r.reporter.enqueue(rowsOf(1));
    const flushes = [r.reporter.flush()];
    for (let i = 0; i < 3; i++) {
      r.reporter.enqueue(rowsOf(1));
      flushes.push(r.reporter.flush());
    }
    await Promise.all(flushes);
    await r.close();
    assert.equal(most, 1);
    assert.equal(
      r.calls.reduce((sum, n) => sum + n, 0),
      4,
    );
  });
});

describe("pickStore on Tinybird", () => {
  test("a missing token stops the start instead of falling back to MongoDB", () => {
    const config = {
      ANALYTICS_STORE: "tinybird",
      TINYBIRD_API_URL: TINYBIRD_ENV.TINYBIRD_API_URL,
      TINYBIRD_SQL_URL: TINYBIRD_ENV.TINYBIRD_SQL_URL,
      TINYBIRD_DATASOURCE: "analytics_events",
      TINYBIRD_APPEND_TOKEN: "test-append-token",
      TINYBIRD_DAILY_SUMMARY_READS: 300,
      TINYBIRD_DAILY_STATS_READS: 300,
    };
    // Only `config` is read on this branch
    const app = { config } as unknown as FastifyInstance;
    assert.throws(() => pickStore(app), /TINYBIRD_READ_TOKEN is required/);
    const withToken = { config: { ...config, TINYBIRD_READ_TOKEN: "t" } };
    assert.equal(pickStore(withToken as unknown as FastifyInstance).store.name, "tinybird");
  });
});

const exportUrl = (limit: number) =>
  `/api/analytics/stats/export?from=${today()}&to=${today()}&limit=${limit}`;

/** JSONEachRow, as Tinybird answers a stats query. */
const rowsAnswer =
  (rows: ReadonlyArray<Record<string, string | number>>): Answer =>
  () =>
    new Response(rows.map((row) => JSON.stringify(row)).join("\n"), { status: HTTP_OK });

describe("/stats/export on Tinybird: shares the cache with /stats, maps failures", () => {
  let app: FastifyInstance;
  let cookie: string;
  before(async () => {
    // A share no test here can spend: a refused read would pass every "503" test below
    app = await tinybirdApp({ TINYBIRD_DAILY_STATS_READS: "50" });
    cookie = await signIn(app, `tb-export-${Date.now()}@example.com`);
  });
  beforeEach(() => {
    sqlCalls = 0;
    sqlAnswer = EMPTY_RESULT;
  });
  after(async () => closeTinybirdApp(app));

  test("exporting the query /stats just loaded reads Tinybird once", async () => {
    assert.equal((await getAs(app, cookie, statsUrl(31))).statusCode, HTTP_OK);
    const res = await getAs(app, cookie, exportUrl(31));
    assert.equal(res.statusCode, HTTP_OK);
    assert.equal(res.headers["content-type"], "text/csv; charset=utf-8");
    assert.equal(sqlCalls, 1);
    assert.equal(app.analyticsReadBudget?.used("stats"), 1);
  });

  test("rows from Tinybird: a CSV with them, and the row-limit header on a full page", async () => {
    sqlAnswer = rowsAnswer([
      { day: today(), count: 3 },
      { day: "=1+1", count: 1 },
    ]);
    const res = await getAs(app, cookie, exportUrl(2));
    assert.equal(res.statusCode, HTTP_OK);
    assert.equal(res.body, `\uFEFFday,count\r\n${today()},3\r\n'=1+1,1`);
    assert.equal(res.headers["x-row-limit-reached"], "true");
    assert.equal(sqlCalls, 1);
  });

  test("a failed /stats read kept by the cache fails the same export without a new read", async () => {
    sqlAnswer = () => new Response("", { status: HTTP_SERVER_ERROR });
    assert.equal((await getAs(app, cookie, statsUrl(32))).statusCode, 503);
    const res = await getAs(app, cookie, exportUrl(32));
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers["content-disposition"], undefined);
    assert.equal(sqlCalls, 1);
  });

  for (const [label, status] of [
    ["an outage (HTTP 500)", HTTP_SERVER_ERROR],
    ["Tinybird's own 429", HTTP_TOO_MANY],
  ] as const) {
    test(`${label} on the export is a 503 JSON`, async () => {
      sqlAnswer = () => new Response("", { status });
      const res = await getAs(app, cookie, exportUrl(status + 1));
      assert.equal(res.statusCode, 503);
      assert.deepEqual(res.json(), { error: "Service Unavailable", statusCode: 503 });
      assert.equal(sqlCalls, 1, "Tinybird was asked: the 503 is its answer, not a spent share");
    });
  }

  test("an invalid query is a 400 JSON and reads nothing", async () => {
    const res = await getAs(
      app,
      cookie,
      `/api/analytics/stats/export?from=${today()}&to=${today()}&format=xlsx`,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().statusCode, 400);
    assert.equal(sqlCalls, 0);
  });
});

describe("/stats/export on Tinybird: a spent stats share", () => {
  const SHARE = 2;
  let app: FastifyInstance;
  let cookie: string;
  before(async () => {
    // SHARE is what one address may read: a third of the day
    app = await tinybirdApp({ TINYBIRD_DAILY_STATS_READS: String(SHARE * 3) });
    cookie = await signIn(app, `tb-export-spent-${Date.now()}@example.com`);
  });
  after(async () => closeTinybirdApp(app));

  test("once /stats has spent the share the export is a 503 JSON and reads nothing", async () => {
    for (let i = 0; i < SHARE; i++) {
      assert.equal((await getAs(app, cookie, statsUrl(40 + i))).statusCode, HTTP_OK);
    }
    assert.equal(app.analyticsReadBudget?.used("stats"), SHARE);
    sqlCalls = 0;
    const res = await getAs(app, cookie, exportUrl(99));
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.json(), { error: "Service Unavailable", statusCode: 503 });
    assert.equal(sqlCalls, 0);
  });
});

describe("/stats and /stats/export on Tinybird: one per-client limit", () => {
  const LIMIT = 3;
  let app: FastifyInstance;
  let cookie: string;
  before(async () => {
    app = await tinybirdApp({ ANALYTICS_STATS_RATE_LIMIT_MAX: String(LIMIT) });
    cookie = await signIn(app, `tb-shared-limit-${Date.now()}@example.com`);
  });
  after(async () => closeTinybirdApp(app));

  test(`${LIMIT} requests split across both routes, then either one is a 429`, async () => {
    const ip = "198.51.100.22";
    assert.equal((await getAs(app, cookie, statsUrl(10), ip)).statusCode, HTTP_OK);
    assert.equal((await getAs(app, cookie, exportUrl(10), ip)).statusCode, HTTP_OK);
    assert.equal((await getAs(app, cookie, statsUrl(10), ip)).statusCode, HTTP_OK);
    const refused = await getAs(app, cookie, exportUrl(10), ip);
    assert.equal(refused.statusCode, HTTP_TOO_MANY);
    assert.match(String(refused.headers["retry-after"]), /^\d+$/);
    assert.equal(refused.headers["content-disposition"], undefined);
    assert.deepEqual(refused.json(), {
      error: "Too many stats requests, try again later",
      statusCode: HTTP_TOO_MANY,
    });
    assert.equal((await getAs(app, cookie, statsUrl(10), ip)).statusCode, HTTP_TOO_MANY);
  });

  test("another client still has its own count", async () => {
    assert.equal((await getAs(app, cookie, exportUrl(10), "198.51.100.23")).statusCode, HTTP_OK);
  });

  test("guests are refused before the limit counts them", async () => {
    const ip = "198.51.100.24";
    for (let i = 0; i < LIMIT + 2; i++) {
      const guest = await app.inject({ method: "GET", url: exportUrl(10), remoteAddress: ip });
      assert.equal(guest.statusCode, HTTP_UNAUTHORIZED);
    }
    assert.equal((await getAs(app, cookie, exportUrl(10), ip)).statusCode, HTTP_OK);
  });
});
