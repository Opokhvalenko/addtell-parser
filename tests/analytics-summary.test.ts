import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import {
  type AudienceSummary,
  createSummaryCache,
  summaryWindow,
} from "../src/modules/analytics/service.js";
import { closeTestApp, createTestAppWithEnv, stubQuery } from "./setup.js";

/**
 * `GET /api/analytics/summary`: public site-wide totals for the Advertise page (last 30 days).
 * The route tests run with the cache off; the cache is tested on its own with a fake clock.
 */
const SUMMARY_FIELDS = ["auctions", "bids", "from", "pageViews", "to", "wins"];
const SUMMARY_RATE_LIMIT = 60;
const DECOY_EVENTS = 120;

let app: FastifyInstance;

const summary = (query = "", ip = "198.51.100.7") =>
  app.inject({ method: "GET", url: `/api/analytics/summary${query}`, remoteAddress: ip });

/** Stored events of the given names, now. */
async function seed(names: string[]): Promise<void> {
  await seedMany(names, new Date());
}

async function seedAt(name: string, ts: Date): Promise<void> {
  await seedMany([name], ts);
}

async function seedMany(names: string[], ts: Date): Promise<void> {
  await app.prisma.analyticsEvent.createMany({
    data: names.map((event) => ({
      ts,
      event,
      adapter: "",
      adUnitCode: "",
      bidder: "",
      creativeId: "",
      cpm: 0,
      cur: "",
      uid: "",
      sid: "",
      page: "",
      ref: "",
      adomain: [],
    })),
  });
}

describe("audience summary route", () => {
  before(async () => {
    app = await createTestAppWithEnv({ ANALYTICS_SUMMARY_CACHE_MS: "0" });
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.analyticsEvent.deleteMany();
  });

  test("a guest gets exactly the six fields, mapped from the stored events", async () => {
    await seed([
      "pageLoad",
      "pageLoad",
      "auctionInit",
      "bidResponse",
      "bidResponse",
      "bidResponse",
      "bidWon",
      "win",
      "somethingElse",
    ]);
    const res = await summary();
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json<AudienceSummary>();
    assert.deepEqual(Object.keys(body).sort(), SUMMARY_FIELDS);
    assert.deepEqual(
      { pageViews: body.pageViews, auctions: body.auctions, bids: body.bids, wins: body.wins },
      { pageViews: 2, auctions: 1, bids: 3, wins: 2 },
    );
  });

  test("an empty site is all zeros", async () => {
    const body = (await summary()).json<AudienceSummary>();
    assert.deepEqual([body.pageViews, body.auctions, body.bids, body.wins], [0, 0, 0, 0]);
  });

  test("the window is the last 30 days, today included (UTC), exact at both edges", async () => {
    const w = summaryWindow(new Date());
    await seedAt("pageLoad", w.from); // first instant: counted
    await seedAt("pageLoad", new Date(w.toExclusive.getTime() - 1)); // last instant: counted
    await seedAt("pageLoad", new Date(w.from.getTime() - 1)); // a moment too old
    await seedAt("pageLoad", w.toExclusive); // tomorrow
    const body = (await summary()).json<AudienceSummary>();
    assert.equal(body.pageViews, 2);
    assert.equal(body.from, w.fromDay);
    assert.equal(body.to, w.toDay);
  });

  test("a malformed count from the store is a 503, not zero", async () => {
    const restore = stubQuery(app.prisma.analyticsEvent, "aggregateRaw", () =>
      Promise.resolve([{ event: "pageLoad", count: { $numberLong: "5" }, wins: 0 }]),
    );
    try {
      assert.equal((await summary()).statusCode, 503);
    } finally {
      restore();
    }
  });

  test("made-up event names cannot push the real ones out of the totals", async () => {
    // The ingest route is public: anyone can store events with any name
    const decoys = Array.from({ length: DECOY_EVENTS }, (_, i) => `a${String(i).padStart(3, "0")}`);
    await seed([...decoys, "pageLoad", "auctionInit"]);
    const body = (await summary()).json<AudienceSummary>();
    assert.equal(body.pageViews, 1);
    assert.equal(body.auctions, 1);
  });

  test("any query parameter is a 400", async () => {
    for (const query of ["?days=365", "?from=2020-01-01", "?x"]) {
      assert.equal((await summary(query)).statusCode, 400, query);
    }
  });

  test("a store failure is a 503 without internal details", async () => {
    const restore = stubQuery(app.prisma.analyticsEvent, "aggregateRaw", () =>
      Promise.reject(new Error("getaddrinfo ENOTFOUND analytics.internal")),
    );
    try {
      const res = await summary();
      assert.equal(res.statusCode, 503);
      // The error handler never sends 5xx details; the page only needs the status
      assert.doesNotMatch(res.body, /ENOTFOUND|internal/);
    } finally {
      restore();
    }
  });

  test(`more than ${SUMMARY_RATE_LIMIT} requests a minute from one address get 429`, async () => {
    const ip = "198.51.100.99";
    for (let i = 0; i < SUMMARY_RATE_LIMIT; i++) {
      assert.equal((await summary("", ip)).statusCode, 200, `request ${i + 1}`);
    }
    assert.equal((await summary("", ip)).statusCode, 429);
  });
});

describe("audience summary cache (route)", () => {
  before(async () => {
    app = await createTestAppWithEnv({});
  });
  after(async () => {
    await closeTestApp(app);
  });

  test("two calls within the cache time read the store once", async () => {
    let calls = 0;
    const restore = stubQuery(app.prisma.analyticsEvent, "aggregateRaw", () => {
      calls += 1;
      return Promise.resolve([]);
    });
    try {
      assert.equal((await summary()).statusCode, 200);
      assert.equal((await summary()).statusCode, 200);
      assert.equal(calls, 1);
    } finally {
      restore();
    }
  });
});

describe("createSummaryCache", () => {
  const value = (to: string): AudienceSummary => ({
    from: to,
    to,
    pageViews: 1,
    auctions: 0,
    bids: 0,
    wins: 0,
  });

  test("concurrent cold calls share one load", async () => {
    let loads = 0;
    const get = createSummaryCache(
      async (window) => {
        loads += 1;
        return value(window.toDay);
      },
      { ttlMs: 60_000, now: () => new Date("2026-12-13T10:00:00Z") },
    );
    await Promise.all([get(), get(), get()]);
    assert.equal(loads, 1);
  });

  test("a failed load is not cached", async () => {
    let loads = 0;
    const get = createSummaryCache(
      async (window) => {
        loads += 1;
        if (loads === 1) throw new Error("down");
        return value(window.toDay);
      },
      { ttlMs: 60_000, now: () => new Date("2026-12-13T10:00:00Z") },
    );
    await assert.rejects(get());
    assert.equal((await get()).to, "2026-12-13");
    assert.equal(loads, 2);
  });

  test("a new UTC day loads again even inside the cache time", async () => {
    let now = new Date("2026-12-13T23:59:30Z");
    const get = createSummaryCache(async (window) => value(window.toDay), {
      ttlMs: 60_000,
      now: () => now,
    });
    assert.equal((await get()).to, "2026-12-13");
    now = new Date("2026-12-14T00:00:10Z");
    assert.equal((await get()).to, "2026-12-14");
  });

  test("the cache time starts when a slow load finishes", async () => {
    let loads = 0;
    let now = new Date("2026-12-13T10:00:00Z");
    const get = createSummaryCache(
      async (window) => {
        loads += 1;
        now = new Date("2026-12-13T10:02:00Z"); // the load took two minutes
        return value(window.toDay);
      },
      { ttlMs: 60_000, now: () => now },
    );
    await get();
    await get();
    assert.equal(loads, 1);
  });

  test("a load that never settles does not block callers after the cache time", async () => {
    let loads = 0;
    let now = new Date("2026-12-13T10:00:00Z");
    const get = createSummaryCache(
      (window) => {
        loads += 1;
        return loads === 1
          ? new Promise<AudienceSummary>(() => {})
          : Promise.resolve(value(window.toDay));
      },
      { ttlMs: 60_000, now: () => now },
    );
    void get();
    now = new Date("2026-12-13T10:01:01Z");
    assert.equal((await get()).to, "2026-12-13");
    assert.equal(loads, 2);
  });

  test("after the cache time it loads again", async () => {
    let loads = 0;
    let now = new Date("2026-12-13T10:00:00Z");
    const get = createSummaryCache(
      async (window) => {
        loads += 1;
        return value(window.toDay);
      },
      { ttlMs: 60_000, now: () => now },
    );
    await get();
    now = new Date("2026-12-13T10:01:01Z");
    await get();
    assert.equal(loads, 2);
  });
});

describe("summaryWindow", () => {
  test("30 days ending today, across a month boundary", () => {
    const w = summaryWindow(new Date("2026-03-05T15:00:00Z"));
    assert.equal(w.fromDay, "2026-02-04");
    assert.equal(w.toDay, "2026-03-05");
    assert.equal(w.from.toISOString(), "2026-02-04T00:00:00.000Z");
    assert.equal(w.toExclusive.toISOString(), "2026-03-06T00:00:00.000Z");
  });
});
