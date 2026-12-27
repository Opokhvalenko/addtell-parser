import { strict as assert } from "node:assert";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import {
  type AudienceSummary,
  createSummaryCache,
  summaryWindow,
} from "../src/modules/analytics/service.js";
import { closeTestApp, createTestAppWithEnv, stubQuery } from "./setup.js";

/**
 * `GET /api/analytics/summary`: public site-wide totals for the Advertise page (last 7 days).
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

/** `count` stored events of one name and adapter, now. */
async function seedFrom(adapter: string, name: string, count: number): Promise<void> {
  await seedMany(
    Array.from({ length: count }, () => name),
    new Date(),
    adapter,
  );
}

async function seedMany(names: string[], ts: Date, adapter = ""): Promise<void> {
  await app.prisma.analyticsEvent.createMany({
    data: names.map((event) => ({
      ts,
      event,
      adapter,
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

  test("a win of the own ad server is a bid too: it never sends a bidResponse", async () => {
    await seedFrom("prebid", "bidResponse", 2);
    await seedFrom("adtell", "bidWon", 3);
    await seedFrom("prebid", "bidWon", 1);
    const body = (await summary()).json<AudienceSummary>();
    assert.deepEqual({ bids: body.bids, wins: body.wins }, { bids: 5, wins: 4 });
  });

  test("Prebid wins whose bidResponse was lost still count as bids: never more wins than bids", async () => {
    await seedFrom("prebid", "bidWon", 3);
    await seedFrom("adtell", "bidWon", 2);
    const body = (await summary()).json<AudienceSummary>();
    assert.deepEqual({ bids: body.bids, wins: body.wins }, { bids: 5, wins: 5 });
  });

  test("a Prebid win is not a second bid when its bidResponse is stored", async () => {
    await seedFrom("prebid", "bidResponse", 5);
    await seedFrom("prebid", "bidWon", 2);
    const body = (await summary()).json<AudienceSummary>();
    assert.deepEqual({ bids: body.bids, wins: body.wins }, { bids: 5, wins: 2 });
  });

  test("pages with only own ads (two each, no Prebid) never show more wins than bids", async () => {
    // FE: two own-server ads on each form and account page (sign-in, forms, Stats, My ads,
    // Privacy, 404); only the home page runs a Prebid auction
    await seedFrom("adtell", "bidWon", 6 * 2);
    await seedFrom("prebid", "bidResponse", 3);
    await seedFrom("prebid", "bidWon", 1);
    const body = (await summary()).json<AudienceSummary>();
    assert.deepEqual({ bids: body.bids, wins: body.wins }, { bids: 15, wins: 13 });
  });

  test("an empty site is all zeros", async () => {
    const body = (await summary()).json<AudienceSummary>();
    assert.deepEqual([body.pageViews, body.auctions, body.bids, body.wins], [0, 0, 0, 0]);
  });

  test("the window is the last 7 days, today included (UTC), exact at both edges", async () => {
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

  test(`more than ${SUMMARY_RATE_LIMIT} requests a minute from one address get 429`, async () => {
    const ip = "198.51.100.99";
    for (let i = 0; i < SUMMARY_RATE_LIMIT; i++) {
      assert.equal((await summary("", ip)).statusCode, 200, `request ${i + 1}`);
    }
    assert.equal((await summary("", ip)).statusCode, 429);
  });
});

/**
 * The route serves today's last good summary when a load fails, so these start from an app that
 * has not served one yet.
 */
describe("audience summary route with no good summary yet today", () => {
  beforeEach(async () => {
    app = await createTestAppWithEnv({ ANALYTICS_SUMMARY_CACHE_MS: "0" });
  });
  afterEach(async () => {
    await closeTestApp(app);
  });

  test("a malformed count from the store is a 503, not zero", async () => {
    const restore = stubQuery(app.prisma.analyticsEvent, "aggregateRaw", () =>
      Promise.resolve([{ event: "pageLoad", count: { $numberLong: "5" }, wins: 0, bids: 0 }]),
    );
    try {
      assert.equal((await summary()).statusCode, 503);
    } finally {
      restore();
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
});

describe("audience summary route after a good summary today", () => {
  before(async () => {
    app = await createTestAppWithEnv({ ANALYTICS_SUMMARY_CACHE_MS: "0" });
  });
  after(async () => {
    await closeTestApp(app);
  });

  test("a failed load serves the last good summary", async () => {
    const good = await summary();
    assert.equal(good.statusCode, 200);
    const restore = stubQuery(app.prisma.analyticsEvent, "aggregateRaw", () =>
      Promise.reject(new Error("down")),
    );
    try {
      const res = await summary();
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), good.json());
    } finally {
      restore();
    }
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

  /** Succeeds on the loads listed in `good` (1-based), fails on the others. */
  function flaky(good: number[], clock: () => Date, extra: { failureTtlMs?: number } = {}) {
    let loads = 0;
    const stale: unknown[] = [];
    const get = createSummaryCache(
      async (window) => {
        loads += 1;
        if (!good.includes(loads)) throw new Error(`down ${loads}`);
        return { ...value(window.toDay), pageViews: loads };
      },
      { ttlMs: 60_000, now: clock, onStaleServed: (err) => stale.push(err), ...extra },
    );
    return { get, loads: () => loads, stale };
  }

  test("a failed load after the cache time serves today's last good summary", async () => {
    let now = new Date("2026-12-13T10:00:00Z");
    const c = flaky([1], () => now);
    assert.equal((await c.get()).pageViews, 1);
    now = new Date("2026-12-13T10:05:00Z");
    assert.equal((await c.get()).pageViews, 1);
    assert.equal(c.loads(), 2);
    assert.equal(c.stale.length, 1);
  });

  test("yesterday's good summary is never served on a new day", async () => {
    let now = new Date("2026-12-13T23:59:00Z");
    const c = flaky([1], () => now);
    await c.get();
    now = new Date("2026-12-14T00:01:00Z");
    await assert.rejects(c.get(), /down 2/);
  });

  test("with no good summary yet the failure reaches the caller", async () => {
    const c = flaky([], () => new Date("2026-12-13T10:00:00Z"));
    await assert.rejects(c.get(), /down 1/);
    assert.equal(c.stale.length, 0);
  });

  test("a kept failure is not loaded again, and serving it is reported once a minute", async () => {
    let now = new Date("2026-12-13T10:00:00Z");
    const c = flaky([1, 3], () => now, { failureTtlMs: 60_000 });
    await c.get();
    now = new Date("2026-12-13T10:01:00Z");
    for (let i = 0; i < 3; i++) assert.equal((await c.get()).pageViews, 1);
    assert.equal(c.loads(), 2);
    assert.equal(c.stale.length, 1);
    now = new Date("2026-12-13T10:02:00Z");
    assert.equal((await c.get()).pageViews, 3);
  });

  test("failures that are not kept are still reported at most once a minute", async () => {
    let now = new Date("2026-12-13T10:00:00Z");
    const c = flaky([1], () => now);
    await c.get();
    now = new Date("2026-12-13T10:01:00Z");
    for (let i = 0; i < 3; i++) await c.get();
    assert.equal(c.loads(), 4);
    assert.equal(c.stale.length, 1);
    now = new Date("2026-12-13T10:02:00Z");
    await c.get();
    assert.equal(c.stale.length, 2);
  });

  /** A summary cache whose loads all fail, with a fallback (the Redis cache) that counts calls. */
  function withFallback(
    fallbackValue: AudienceSummary | undefined | "reject",
    clock: () => Date,
    extra: { failureTtlMs?: number; firstLoadGood?: boolean } = {},
  ) {
    let loads = 0;
    const asked: string[] = [];
    const stale: unknown[] = [];
    const get = createSummaryCache(
      async (window) => {
        loads += 1;
        if (extra.firstLoadGood && loads === 1) return { ...value(window.toDay), pageViews: 7 };
        throw new Error(`down ${loads}`);
      },
      {
        ttlMs: 60_000,
        now: clock,
        onStaleServed: (err) => stale.push(err),
        ...(extra.failureTtlMs !== undefined && { failureTtlMs: extra.failureTtlMs }),
        fallback: async (window) => {
          asked.push(window.toDay);
          if (fallbackValue === "reject") throw new Error("redis down");
          return fallbackValue;
        },
      },
    );
    return { get, asked, stale, loads: () => loads };
  }

  test("with no good summary in memory, a failed load serves the fallback's summary", async () => {
    const kept = { ...value("2026-12-13"), pageViews: 42 };
    const c = withFallback(kept, () => new Date("2026-12-13T10:00:00Z"));
    assert.deepEqual(await c.get(), kept);
    assert.deepEqual(c.asked, ["2026-12-13"]);
    assert.equal(c.stale.length, 1, "reported like a memory fallback");
  });

  test("a found fallback becomes the last good one: the fallback is not asked again", async () => {
    let now = new Date("2026-12-13T10:00:00Z");
    const kept = { ...value("2026-12-13"), pageViews: 42 };
    const c = withFallback(kept, () => now);
    await c.get();
    now = new Date("2026-12-13T10:00:30Z");
    assert.equal((await c.get()).pageViews, 42);
    assert.equal(c.asked.length, 1);
    assert.equal(c.loads(), 2);
  });

  test("the fallback is asked once per kept failure, not on every call", async () => {
    const c = withFallback(undefined, () => new Date("2026-12-13T10:00:00Z"), {
      failureTtlMs: 60_000,
    });
    for (let i = 0; i < 3; i += 1) await assert.rejects(c.get(), /down 1/);
    assert.equal(c.loads(), 1);
    assert.equal(c.asked.length, 1);
    assert.equal(c.stale.length, 0);
  });

  test("the fallback is not asked while a last good summary of the day is in memory", async () => {
    let now = new Date("2026-12-13T10:00:00Z");
    const c = withFallback({ ...value("2026-12-13"), pageViews: 42 }, () => now, {
      firstLoadGood: true,
    });
    assert.equal((await c.get()).pageViews, 7);
    now = new Date("2026-12-13T10:05:00Z");
    assert.equal((await c.get()).pageViews, 7);
    assert.deepEqual(c.asked, []);
  });

  test("a fallback that fails or finds nothing leaves the load's error", async () => {
    for (const fallbackValue of ["reject", undefined] as const) {
      const c = withFallback(fallbackValue, () => new Date("2026-12-13T10:00:00Z"));
      await assert.rejects(c.get(), /down 1/);
    }
  });

  test("a kept failure from yesterday is not served on a new day", async () => {
    let now = new Date("2026-12-13T23:58:00Z");
    const c = flaky([1, 3], () => now, { failureTtlMs: 60_000 });
    await c.get();
    now = new Date("2026-12-13T23:59:30Z");
    await c.get(); // load 2 fails and is kept until 00:00:30; today's good one is served
    now = new Date("2026-12-14T00:00:01Z");
    assert.equal((await c.get()).to, "2026-12-14");
    assert.equal(c.loads(), 3);
  });
});

describe("summaryWindow", () => {
  test("7 days ending today, across a month boundary", () => {
    const w = summaryWindow(new Date("2026-03-05T15:00:00Z"));
    assert.equal(w.fromDay, "2026-02-27");
    assert.equal(w.toDay, "2026-03-05");
    assert.equal(w.from.toISOString(), "2026-02-27T00:00:00.000Z");
    assert.equal(w.toExclusive.toISOString(), "2026-03-06T00:00:00.000Z");
  });
});
