import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import configPlugin from "../src/config/index.js";
import { freshCutoff, readStoredFeed } from "../src/modules/feed/feedService.js";
import {
  closeTestApp,
  createTestApp,
  createTestAppWithSources,
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
} from "./setup.js";

/** `FEEDS_MAX_AGE_DAYS` as the config loads it from `value` (unset when undefined). */
async function loadMaxAgeDays(value: string | undefined): Promise<number> {
  const previous = process.env.FEEDS_MAX_AGE_DAYS;
  if (value === undefined) delete process.env.FEEDS_MAX_AGE_DAYS;
  else process.env.FEEDS_MAX_AGE_DAYS = value;
  const bare = Fastify({ logger: false });
  try {
    await bare.register(configPlugin);
    await bare.ready();
    return bare.config.FEEDS_MAX_AGE_DAYS;
  } finally {
    await bare.close();
    if (previous === undefined) delete process.env.FEEDS_MAX_AGE_DAYS;
    else process.env.FEEDS_MAX_AGE_DAYS = previous;
  }
}

// No network in these tests: a stored feed is served from the database. Fetching itself is
// covered by tests/safe-fetch.test.ts against a local server.
let app: FastifyInstance;

describe("Feed module", () => {
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.feedItem.deleteMany();
    await app.prisma.feed.deleteMany();
  });

  test("GET /api/feed serves the stored default feed without fetching it again", async (t) => {
    const url = app.config.DEFAULT_FEED_URL;
    assert.ok(url);
    const feed = await app.prisma.feed.create({ data: { url, title: "Stored feed" } });
    await app.prisma.feedItem.create({
      data: { feedId: feed.id, link: "https://example.com/a", title: "First story" },
    });
    const syncOnce = t.mock.method(app.feedRefresher, "syncOnce");

    const response = await app.inject({ method: "GET", url: "/api/feed" });
    assert.equal(response.statusCode, 200);
    assert.equal(syncOnce.mock.callCount(), 0);
    const body = response.json() as { title: string; url: string; items: Array<{ title: string }> };
    assert.equal(body.title, "Stored feed");
    assert.equal(body.url, url);
    assert.deepEqual(
      body.items.map((i) => i.title),
      ["First story"],
    );
  });

  test("GET /api/feed answers 502 when a configured source fails and nothing is cached", async () => {
    const sources = [
      "https://feed.invalid/rss", // never resolves (RFC 2606)
      "http://127.0.0.1:1/rss", // an address the fetch guard refuses
    ];
    const withSources = await createTestAppWithSources(sources);
    try {
      for (const source of sources) {
        const response = await withSources.inject({
          method: "GET",
          url: `/api/feed?url=${encodeURIComponent(source)}`,
        });
        assert.equal(response.statusCode, 502, source);
        assert.deepEqual(response.json(), { error: "Bad Gateway", statusCode: 502 });
      }
    } finally {
      await closeTestApp(withSources);
    }
  });

  test("GET /api/feed sends ISO dates, newest first, undated last, at most FEED_RESPONSE_LIMIT", async () => {
    const url = app.config.DEFAULT_FEED_URL;
    assert.ok(url);
    const feed = await app.prisma.feed.create({ data: { url, title: "Новини" } });
    const base = Date.now() - DAY_MS / 2; // recent: inside FEEDS_MAX_AGE_DAYS
    const limit = app.config.FEED_RESPONSE_LIMIT;
    const total = limit + 5; // more than one response holds
    const newestIndex = total - 1;
    // Inserted oldest first, so insert order cannot pass for date order
    await app.prisma.feedItem.createMany({
      data: Array.from({ length: total }, (_, n) => ({
        feedId: feed.id,
        link: `https://example.com/${n}`,
        title: `Story ${n} — «юнікод» 🚀`,
        pubDate: new Date(base + n * MINUTE_MS),
      })),
    });
    await app.prisma.feedItem.create({
      data: { feedId: feed.id, link: "https://example.com/undated", title: "No date" },
    });

    const response = await app.inject({ method: "GET", url: "/api/feed" });
    assert.equal(response.statusCode, 200);
    const body = response.json() as {
      title: string;
      items: Array<{ title: string; pubDate?: string; createdAt: string }>;
    };
    assert.equal(body.title, "Новини");
    assert.equal(body.items.length, limit);
    const newest = body.items[0];
    assert.ok(newest);
    assert.equal(newest.title, `Story ${newestIndex} — «юнікод» 🚀`);
    assert.equal(newest.pubDate, new Date(base + newestIndex * MINUTE_MS).toISOString());
    for (const item of body.items) {
      assert.match(item.pubDate ?? "", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.match(item.createdAt, /^\d{4}-\d{2}-\d{2}T/);
    }
    const times = body.items.map((i) => Date.parse(i.pubDate ?? ""));
    assert.deepEqual(
      times,
      [...times].sort((a, b) => b - a),
    );
  });

  test("GET /api/feed puts an item without a date last and leaves pubDate out", async () => {
    const url = app.config.DEFAULT_FEED_URL;
    assert.ok(url);
    const feed = await app.prisma.feed.create({ data: { url } });
    await app.prisma.feedItem.create({
      data: { feedId: feed.id, link: "https://example.com/undated", title: "No date" },
    });
    const pubDate = new Date(Date.now() - HOUR_MS);
    await app.prisma.feedItem.create({
      data: { feedId: feed.id, link: "https://example.com/dated", title: "Dated", pubDate },
    });

    const response = await app.inject({ method: "GET", url: "/api/feed" });
    assert.equal(response.statusCode, 200);
    const items = (response.json() as { items: Array<{ title: string; pubDate?: string }> }).items;
    assert.deepEqual(
      items.map((i) => i.title),
      ["Dated", "No date"],
    );
    assert.equal(items[0]?.pubDate, pubDate.toISOString());
    assert.equal(items[1] && "pubDate" in items[1], false);
  });

  test("GET /api/feed leaves out news older than FEEDS_MAX_AGE_DAYS, dated or not", async () => {
    const url = app.config.DEFAULT_FEED_URL;
    assert.ok(url);
    const maxAgeMs = app.config.FEEDS_MAX_AGE_DAYS * DAY_MS;
    const expired = new Date(Date.now() - maxAgeMs - DAY_MS);
    const fresh = new Date(Date.now() - maxAgeMs / 2);
    // What production holds right after deploy: old rows no refresh has deleted yet
    const feed = await app.prisma.feed.create({ data: { url, title: "Hacker News" } });
    await app.prisma.feedItem.createMany({
      data: [
        { feedId: feed.id, link: "https://example.com/1", title: "Old", pubDate: expired },
        { feedId: feed.id, link: "https://example.com/2", title: "Fresh", pubDate: fresh },
        // Undated items age from when they were stored, whether `pubDate` is unset or null
        { feedId: feed.id, link: "https://example.com/3", title: "Old unset", createdAt: expired },
        { feedId: feed.id, link: "https://example.com/4", title: "New unset" },
        {
          feedId: feed.id,
          link: "https://example.com/5",
          title: "Old null",
          pubDate: null,
          createdAt: expired,
        },
        { feedId: feed.id, link: "https://example.com/6", title: "New null", pubDate: null },
      ],
    });

    const response = await app.inject({ method: "GET", url: "/api/feed" });

    assert.equal(response.statusCode, 200);
    const titles = (response.json() as { items: Array<{ title: string }> }).items.map(
      (i) => i.title,
    );
    // Undated items share their order by `createdAt` and `id`; only the set matters here
    assert.equal(titles[0], "Fresh");
    assert.deepEqual(titles.slice(1).sort(), ["New null", "New unset"]);
  });

  test("GET /api/feed on a synced feed whose news all expired answers an empty list, no sync", async (t) => {
    const url = app.config.DEFAULT_FEED_URL;
    assert.ok(url);
    const expired = new Date(Date.now() - (app.config.FEEDS_MAX_AGE_DAYS + 1) * DAY_MS);
    const feed = await app.prisma.feed.create({ data: { url, title: "Hacker News" } });
    await app.prisma.feedItem.create({
      data: { feedId: feed.id, link: "https://example.com/old", title: "Old", pubDate: expired },
    });
    const syncOnce = t.mock.method(app.feedRefresher, "syncOnce");

    const response = await app.inject({ method: "GET", url: "/api/feed" });

    assert.equal(response.statusCode, 200);
    assert.deepEqual((response.json() as { items: unknown[] }).items, []);
    // A synced feed is served as it is, even with no news left: no fetch inside the request
    assert.equal(syncOnce.mock.callCount(), 0);
  });

  test("an item exactly FEEDS_MAX_AGE_DAYS old is still served; a millisecond older is not", async () => {
    const url = app.config.DEFAULT_FEED_URL;
    assert.ok(url);
    const now = new Date(Date.UTC(2026, 11, 10, 12, 0, 0));
    const cutoff = freshCutoff(now, app.config.FEEDS_MAX_AGE_DAYS);
    assert.equal(now.getTime() - cutoff.getTime(), app.config.FEEDS_MAX_AGE_DAYS * DAY_MS);
    const justBefore = new Date(cutoff.getTime() - 1);
    const feed = await app.prisma.feed.create({ data: { url } });
    await app.prisma.feedItem.createMany({
      data: [
        { feedId: feed.id, link: "https://example.com/at", pubDate: cutoff },
        { feedId: feed.id, link: "https://example.com/before", pubDate: justBefore },
        { feedId: feed.id, link: "https://example.com/undated-at", createdAt: cutoff },
        { feedId: feed.id, link: "https://example.com/undated-before", createdAt: justBefore },
      ],
    });

    const stored = await readStoredFeed(app, url, now);

    assert.deepEqual(
      stored?.items.map((i) => i.link),
      ["https://example.com/at", "https://example.com/undated-at"],
    );
  });

  test("FEEDS_MAX_AGE_DAYS defaults to 3 and accepts only whole days from 1 to 365", async () => {
    assert.equal(await loadMaxAgeDays(undefined), 3);
    assert.equal(await loadMaxAgeDays("1"), 1);
    assert.equal(await loadMaxAgeDays("365"), 365);
    for (const bad of ["0", "366", "-1", "1.5", "week"]) {
      await assert.rejects(loadMaxAgeDays(bad), /FEEDS_MAX_AGE_DAYS/, bad);
    }
  });

  test("GET /api/feed on a stale feed answers with stored items and asks for one background refresh", async () => {
    const url = app.config.DEFAULT_FEED_URL;
    assert.ok(url);
    const staleSince = new Date(Date.now() - (app.config.FEEDS_STALE_MINUTES + 1) * MINUTE_MS);
    const feed = await app.prisma.feed.create({ data: { url, title: "Old" } });
    await app.prisma.feed.update({ where: { id: feed.id }, data: { updatedAt: staleSince } });
    await app.prisma.feedItem.create({
      data: { feedId: feed.id, link: "https://example.com/old", title: "Old story" },
    });

    // Spy instead of the real refresher: no network in these tests
    const seen: Date[] = [];
    const real = app.feedRefresher.refreshIfStale;
    app.feedRefresher.refreshIfStale = (updatedAt) => {
      seen.push(updatedAt);
      return true;
    };
    try {
      const response = await app.inject({ method: "GET", url: "/api/feed" });
      assert.equal(response.statusCode, 200);
      const items = (response.json() as { items: Array<{ title: string }> }).items;
      assert.deepEqual(
        items.map((i) => i.title),
        ["Old story"],
      );
    } finally {
      app.feedRefresher.refreshIfStale = real;
    }
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.getTime(), staleSince.getTime());
  });

  test("GET /api/feed?force=1 no longer refreshes: the stored feed is served", async () => {
    const url = app.config.DEFAULT_FEED_URL;
    assert.ok(url);
    const feed = await app.prisma.feed.create({ data: { url } });
    await app.prisma.feedItem.create({
      data: { feedId: feed.id, link: "https://example.com/a", title: "Stored story" },
    });
    // Every way to refresh is watched; the stale check keeps its real answer (fresh feed: false)
    const refresher = app.feedRefresher;
    const real = { ...refresher };
    const started: string[] = [];
    const staleAnswers: boolean[] = [];
    refresher.refreshAll = async () => {
      started.push("refreshAll");
      return [];
    };
    refresher.syncOnce = async (target) => {
      started.push(`syncOnce ${target}`);
    };
    refresher.refreshIfStale = (updatedAt) => {
      const answer = real.refreshIfStale(updatedAt);
      staleAnswers.push(answer);
      return answer;
    };
    try {
      // Unknown query keys are dropped app-wide (`removeAdditional: "all"`), so this is plain GET
      const response = await app.inject({ method: "GET", url: "/api/feed?force=1" });
      assert.equal(response.statusCode, 200);
      const items = (response.json() as { items: Array<{ title: string }> }).items;
      assert.deepEqual(
        items.map((i) => i.title),
        ["Stored story"],
      );
    } finally {
      Object.assign(refresher, real);
    }
    assert.deepEqual(started, []);
    assert.deepEqual(staleAnswers, [false]);
    const after = await app.prisma.feed.findUniqueOrThrow({ where: { url } });
    assert.equal(after.updatedAt.getTime(), feed.updatedAt.getTime());
  });

  test("GET /api/feed rejects a malformed URL", async () => {
    const response = await app.inject({ method: "GET", url: "/api/feed?url=invalid-url" });
    assert.equal(response.statusCode, 400);
  });

  test("GET /api/article/:id answers 400 for an id that is not an ObjectId", async () => {
    const response = await app.inject({ method: "GET", url: "/api/article/non-existent-id" });
    assert.equal(response.statusCode, 400);
  });

  test("GET /api/article/:id answers 404 for an unknown article", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/article/0123456789abcdef01234567",
    });
    assert.equal(response.statusCode, 404);
  });
});
