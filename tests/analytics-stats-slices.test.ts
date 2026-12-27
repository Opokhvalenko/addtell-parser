import { strict as assert } from "node:assert";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { toRow } from "../src/modules/analytics/service.js";
import {
  CPM_ROWS,
  CREATIVE_ROWS,
  HOSTILE_ID,
  hourAdapterRows,
  STATS_EVENTS,
  WIN_CPMS,
} from "./fixtures/stats-events.js";
import { closeTestApp, createTestAppWithEnv, DAY_MS, signInAs, stubQuery } from "./setup.js";

// Yesterday (UTC): a whole stored day, well inside the 8-day TTL of the events
const DAY = new Date(Date.now() - DAY_MS).toISOString().slice(0, 10);
const RANGE = `from=${DAY}&to=${DAY}`;
const ALL_METRICS = "metrics=count,wins,bids,cpmAvg";

let app: FastifyInstance;
let cookie: string;
let reads = 0;
let restoreReads: () => void;

/** The stats cache stays on: each test uses its own query, so a count of reads is exact. */
const stats = (query: string) =>
  app.inject({ method: "GET", url: `/api/analytics/stats?${RANGE}&${query}`, headers: { cookie } });

async function readsOf(query: string): Promise<{ status: number; body: unknown; reads: number }> {
  const before = reads;
  const res = await stats(query);
  return { status: res.statusCode, body: res.json(), reads: reads - before };
}

const average = (values: number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;

describe("/stats on MongoDB: slices, filters, pages", () => {
  before(async () => {
    // One client sends ~70 requests here: over the default 60 a minute of the global limit
    app = await createTestAppWithEnv({ RATE_LIMIT_MAX: "1000" });
    await app.prisma.analyticsEvent.deleteMany();
    await app.prisma.analyticsEvent.createMany({
      data: STATS_EVENTS.map(({ at, event }) => toRow(event, new Date(`${DAY}T${at}:00Z`))),
    });
    cookie = await signInAs(app, "stats-slices@example.com");
    const delegate = app.prisma.analyticsEvent;
    const original = delegate.aggregateRaw.bind(delegate);
    restoreReads = stubQuery(delegate, "aggregateRaw", (args: Parameters<typeof original>[0]) => {
      reads += 1;
      return original(args);
    });
  });
  after(async () => {
    restoreReads();
    await app.prisma.analyticsEvent.deleteMany();
    await app.prisma.user.deleteMany({ where: { email: "stats-slices@example.com" } });
    await closeTestApp(app);
  });

  test("hour and adapter slices: UTC hour starts, '' for no adapter, raw bids per row", async () => {
    const res = await stats(`groupBy=hour,adapter&${ALL_METRICS}`);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), hourAdapterRows(DAY));
  });

  test("cpm slice: rounded half up to cents (0.125 → 0.13, 1.2345 → 1.23), no price → 0", async () => {
    const res = await stats("groupBy=cpm&metrics=count");
    assert.deepEqual(res.json(), CPM_ROWS);
  });

  test("creativeId slice: byte order, unicode and hostile ids kept as stored", async () => {
    const res = await stats("groupBy=creativeId&metrics=count");
    assert.deepEqual(res.json(), CREATIVE_ROWS);
  });

  test("all six slices: each row has exactly the slices in the requested order, then metrics", async () => {
    const res = await stats("groupBy=cpm,creativeId,adapter,event,hour,day&metrics=wins,count");
    const rows = res.json() as Array<Record<string, unknown>>;
    assert.equal(rows.length, 8);
    for (const row of rows) {
      assert.deepEqual(Object.keys(row), [
        "cpm",
        "creativeId",
        "adapter",
        "event",
        "hour",
        "day",
        "wins",
        "count",
      ]);
    }
  });

  test("today's dashboard query: an array, slices before metrics as the SQL stores answer today", async () => {
    const res = await stats("groupBy=day&metrics=count&limit=100");
    assert.equal(res.body, JSON.stringify([{ day: DAY, count: 8 }]));
  });

  test("the new slices and filters work in the old mode too, up to limit", async () => {
    const res = await stats(`groupBy=hour,adapter&${ALL_METRICS}&limit=2`);
    assert.deepEqual(res.json(), hourAdapterRows(DAY).slice(0, 2));
  });

  describe("filters", () => {
    const counts = async (query: string) =>
      (await stats(`groupBy=day&metrics=count&${query}`)).json();

    test("creativeId matches exactly: unicode only itself, a hostile id only itself", async () => {
      assert.deepEqual(await counts("creativeId=%D0%BA%D1%80%D0%B5%D0%BE-1"), [
        { day: DAY, count: 2 },
      ]);
      assert.deepEqual(await counts(`creativeId=${encodeURIComponent(HOSTILE_ID)}`), [
        { day: DAY, count: 1 },
      ]);
      assert.deepEqual(await counts("creativeId=A"), []);
    });

    test("event and adapter combine with AND", async () => {
      assert.deepEqual(await counts("event=bidWon&adapter=adtell"), [{ day: DAY, count: 3 }]);
      assert.deepEqual(await counts("event=bidResponse&adapter=adtell"), []);
    });

    test("cpmMin = cpmMax = a row's cpm returns that row (the bound is on the rounded CPM)", async () => {
      const res = await stats("groupBy=cpm&metrics=count&cpmMin=0.13&cpmMax=0.13");
      assert.deepEqual(res.json(), [{ cpm: 0.13, count: 2 }]);
    });

    test("every cpm of the slice, as both bounds, returns its own row", async () => {
      for (const row of CPM_ROWS) {
        const res = await stats(`groupBy=cpm&metrics=count&cpmMin=${row.cpm}&cpmMax=${row.cpm}`);
        assert.deepEqual(res.json(), [row], String(row.cpm));
      }
    });

    test("both bounds are inclusive; cpmMin=0 includes events without a price", async () => {
      const at2 = await stats("groupBy=cpm&metrics=count&cpmMin=2&cpmMax=3");
      assert.deepEqual(at2.json(), CPM_ROWS.slice(3));
      const free = await stats("groupBy=cpm&metrics=count&cpmMin=0&cpmMax=0");
      assert.deepEqual(free.json(), [{ cpm: 0, count: 2 }]);
    });
  });

  describe("pages", () => {
    const all = hourAdapterRows(DAY);
    const totals = { count: 8, wins: 5, bids: 4 };

    test("pages in a row do not overlap and keep the order of the whole list", async () => {
      const pages = [];
      for (const page of [1, 2, 3]) {
        const res = await stats(`groupBy=hour,adapter&${ALL_METRICS}&page=${page}&pageSize=2`);
        assert.equal(res.statusCode, 200, res.body);
        pages.push(res.json() as { rows: unknown[] });
      }
      assert.deepEqual(
        pages.flatMap((p) => p.rows),
        all,
      );
    });

    test("an envelope with the page, the size, totalRows and totals over all rows", async () => {
      const { body, reads: n } = await readsOf(
        `groupBy=hour,adapter&${ALL_METRICS}&page=2&pageSize=2&cpmMax=1000`,
      );
      const { totals: got, ...rest } = body as { totals: Record<string, number | null> };
      assert.deepEqual(rest, { rows: all.slice(2, 4), page: 2, pageSize: 2, totalRows: 5 });
      const { cpmAvg, ...sums } = got;
      assert.deepEqual(sums, totals);
      assert.ok(Math.abs(Number(cpmAvg) - average(WIN_CPMS)) < 1e-9, String(cpmAvg));
      assert.equal(n, 1, "one read per page");
    });

    test("total cpmAvg: win CPMs over wins, not over rows, not an average of row averages", async () => {
      // 3 adapter rows, 5 wins; the rows' averages (null, 0.75, 2.11725) average to 1.43
      const res = await stats("groupBy=adapter&metrics=cpmAvg,wins&page=1&pageSize=1");
      const { totals, totalRows } = res.json() as { totals: { cpmAvg: number }; totalRows: number };
      assert.equal(totalRows, 3);
      assert.ok(Math.abs(totals.cpmAvg - average(WIN_CPMS)) < 1e-9, String(totals.cpmAvg));
    });

    test("totals hold the requested metrics only; cpmAvg is null without wins", async () => {
      const res = await stats("groupBy=adapter&metrics=cpmAvg&event=bidRequested&page=1");
      assert.deepEqual(res.json(), {
        rows: [{ adapter: "prebid", cpmAvg: null }],
        page: 1,
        pageSize: 100,
        totalRows: 1,
        totals: { cpmAvg: null },
      });
    });

    test("a page past the end: no rows, the real totals, a second read", async () => {
      const { body, reads: n } = await readsOf(
        "groupBy=hour,adapter&metrics=count&page=9&pageSize=3",
      );
      assert.deepEqual(body, {
        rows: [],
        page: 9,
        pageSize: 3,
        totalRows: 5,
        totals: { count: 8 },
      });
      assert.equal(n, 2);
    });

    test("no matching row on page 1: zero totals, null cpmAvg, one read", async () => {
      const { body, reads: n } = await readsOf(
        `groupBy=day&${ALL_METRICS}&creativeId=none&page=1&pageSize=7`,
      );
      assert.deepEqual(body, {
        rows: [],
        page: 1,
        pageSize: 7,
        totalRows: 0,
        totals: { count: 0, wins: 0, bids: 0, cpmAvg: null },
      });
      assert.equal(n, 1);
    });

    test("requests that differ only in the page or a filter never share a cache entry", async () => {
      const page = async (query: string) =>
        (
          (await stats(`groupBy=adapter&metrics=count&pageSize=1&${query}`)).json() as {
            rows: unknown[];
          }
        ).rows;
      assert.notDeepEqual(await page("page=1"), await page("page=2"));
      assert.notDeepEqual(await page("page=1&adapter=adtell"), await page("page=1&adapter=prebid"));
    });

    test("a store row without total columns in paged mode is an error, not zero totals", async () => {
      const restore = stubQuery(app.prisma.analyticsEvent, "aggregateRaw", () =>
        Promise.resolve([{ day: DAY, count: 1 }]),
      );
      try {
        const res = await stats("groupBy=day&metrics=count&page=1&pageSize=11");
        assert.equal(res.statusCode, 500);
        assert.deepEqual(res.json(), { error: "Internal Server Error", statusCode: 500 });
      } finally {
        restore();
      }
    });
  });

  describe("refused queries: 400, no store read", () => {
    const refused: Array<[string, string]> = [
      ["limit with page", "page=1&limit=10"],
      ["limit with pageSize", "pageSize=10&limit=10"],
      ["page × pageSize over 100 000", "page=101&pageSize=1000"],
      ["page 0", "page=0"],
      ["page over 10 000", "page=10001&pageSize=1"],
      ["pageSize over 1 000", "pageSize=1001"],
      ["cpmMin above cpmMax", "cpmMin=2&cpmMax=1"],
      ["cpmMax over 1 000", "cpmMax=1000.5"],
      ["a negative cpmMin", "cpmMin=-1"],
      ["an empty cpmMin (Ajv does not coerce '' to a number)", "cpmMin="],
      ["an empty cpmMax", "cpmMax="],
      ["a blank cpmMax (Ajv would read ' ' as 0)", "cpmMax=%20"],
      ["a cpmMin of '+' (a space after decoding)", "cpmMin=+"],
      ["an empty adapter", "adapter="],
      ["an empty event", "event="],
      ["an empty creativeId", "creativeId="],
      ["an adapter given twice", "adapter=a&adapter=b"],
      ["a cpmMin given twice", "cpmMin=1&cpmMin=2"],
      ["an event name that breaks the pattern", "event=1bid"],
      ["an adapter over 64 characters", `adapter=${"a".repeat(65)}`],
      ["a creativeId over 128 characters", `creativeId=${"c".repeat(129)}`],
      ["a non-numeric cpmMin", "cpmMin=abc"],
      // Ajv turns these into an infinite number and skips minimum / maximum for it
      ["an infinite cpmMin", "cpmMin=Infinity"],
      ["an infinite cpmMin above a minus infinite cpmMax", "cpmMin=Infinity&cpmMax=-Infinity"],
      ["a cpmMax past the float range (1e400)", "cpmMax=1e400"],
      ["an infinite limit", "limit=Infinity"],
      ["an infinite page", "page=Infinity"],
      ["a minus infinite page", "page=-Infinity"],
      ["an infinite pageSize", "pageSize=Infinity"],
      ["a minus infinite pageSize", "pageSize=-Infinity"],
    ];
    for (const [name, query] of refused) {
      test(name, async () => {
        const { status, body, reads: n } = await readsOf(`groupBy=day&${query}`);
        assert.equal(status, 400, JSON.stringify(body));
        assert.equal(n, 0);
      });
    }

    test("the export refuses an empty filter, an infinite number and paging keys, with no read", async () => {
      for (const query of [
        "cpmMin=",
        "pageSize=5",
        "cpmMin=Infinity",
        "cpmMax=1e400",
        "limit=Infinity",
        "limit=-Infinity",
      ]) {
        const before = reads;
        const res = await app.inject({
          method: "GET",
          url: `/api/analytics/stats/export?${RANGE}&${query}`,
          headers: { cookie },
        });
        assert.equal(res.statusCode, 400, query);
        assert.equal(reads - before, 0, query);
      }
    });

    test("bounds that are allowed answer 200", async () => {
      for (const query of [
        "page=100&pageSize=1000",
        "cpmMin=0&cpmMax=1000",
        `adapter=${"a".repeat(64)}`,
        `creativeId=${"c".repeat(128)}`,
        "event=ad.module:load_2-x",
      ]) {
        const res = await stats(`groupBy=day&${query}`);
        assert.equal(res.statusCode, 200, `${query}: ${res.body}`);
      }
    });
  });
});
