import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Fastify, { type FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { parseFeedXml } from "../src/modules/feed/feedParser.js";
import { createFeedRefresher, type FeedRefresher } from "../src/modules/feed/feedRefresh.js";
import {
  NEVER_SYNCED,
  type ParsedFeed,
  readStoredFeed,
  syncFeed,
  toItemData,
} from "../src/modules/feed/feedService.js";
import { allowedFeedUrls } from "../src/modules/feed/sources.js";
import schedulePlugin from "../src/plugins/schedule.plugin.js";
import { UpstreamError } from "../src/utils/safe-fetch.js";
import { fakeParser, gate, HANG_GUARD, items, recent, withAppRefresher } from "./feed-helpers.js";
import {
  closeTestApp,
  createTestApp,
  createTestAppWithSources,
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
} from "./setup.js";

/** How long the idle() test waits before checking that idle() is still pending. */
const SETTLE_MS = 50;

const MONGO_MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;

/** A failure `withRetry` does not retry (4xx), so failing tests stay fast. */
function notFound(): Error {
  return Object.assign(new Error("upstream 404"), { statusCode: 404 });
}

let app: FastifyInstance;

describe("Feed refresh", () => {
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

  test("refreshAll stores new items and keeps only the newest FEEDS_KEEP_PER_FEED", async () => {
    const url = app.config.DEFAULT_FEED_URL;
    assert.ok(url);
    const keep = app.config.FEEDS_KEEP_PER_FEED;
    const created = await app.prisma.feed.create({ data: { url } });
    // The stale check reads `updatedAt`: a refresh must move it even when the title is the same
    const feed = await app.prisma.feed.update({
      where: { id: created.id },
      data: { updatedAt: new Date(Date.UTC(2025, 9, 5)) },
    });
    // Older than the new items but not expired: only the keep-N prune removes them
    const olderBase = Date.now() - DAY_MS / 2;
    // One second apart: even `keep` = 1000 (the config maximum) stays older than the new items
    const stepMs = 1000;
    assert.ok(
      olderBase + (keep + 50) * stepMs < recent().getTime(),
      "keep too large for this test",
    );
    await app.prisma.feedItem.createMany({
      data: Array.from({ length: keep + 50 }, (_, n) => ({
        feedId: feed.id,
        link: `https://example.com/old/${n}`,
        pubDate: new Date(olderBase + n * stepMs),
      })),
    });
    const fresh = items("new", 10, recent());
    const { parse } = fakeParser(() => ({ title: "Hacker News", items: fresh }));

    const results = await createFeedRefresher(app, { parse }).refreshAll();

    // Every configured source (a local .env may list more than the default)
    assert.deepEqual(
      results,
      [...allowedFeedUrls(app.config)].map((source) => ({ url: source, ok: true })),
    );
    assert.equal(await app.prisma.feedItem.count({ where: { feedId: feed.id } }), keep);
    const newest = await app.prisma.feedItem.findMany({
      where: { feedId: feed.id },
      orderBy: { pubDate: "desc" },
      take: 10,
    });
    assert.deepEqual(newest.map((i) => i.link).sort(), fresh.map((i) => i.link).sort());
    const stored = await app.prisma.feed.findUniqueOrThrow({ where: { url } });
    assert.equal(stored.title, "Hacker News");
    assert.ok(stored.updatedAt.getTime() > feed.updatedAt.getTime());
  });

  // rss-parser hands over an object for an empty element with an attribute
  describe("a feed element that is not text counts as missing", () => {
    const good = `<item><title>Good</title><link>https://news.example/good</link><guid>g</guid></item>`;
    const bad = {
      title: "Bad",
      link: "https://news.example/bad",
      guid: "b",
      pubDate: null as Date | null,
    };

    /** Collects `item` and a good story, which must be stored whatever `item` is. */
    async function collect(item: string, channelTitle = "<title>News</title>") {
      const url = "https://feeds.example/rss";
      const xml = `<rss version="2.0"><channel>${channelTitle}${item}${good}</channel></rss>`;
      await syncFeed(app, url, () => parseFeedXml(xml));
      const feed = await app.prisma.feed.findUniqueOrThrow({
        where: { url },
        include: { items: { orderBy: { link: "asc" } } },
      });
      assert.notEqual(feed.updatedAt.getTime(), NEVER_SYNCED.getTime(), "the feed is synced");
      const stories = feed.items.map(({ title, link, guid, pubDate }) => ({
        title,
        link,
        guid,
        pubDate,
      }));
      assert.deepEqual(stories.at(-1), {
        title: "Good",
        link: "https://news.example/good",
        guid: "g",
        pubDate: null,
      });
      return { title: feed.title, others: stories.slice(0, -1) };
    }

    const link = `<link>${bad.link}</link>`;

    test("pubDate: the story is stored without a date", async () => {
      const { others } = await collect(
        `<item><title>Bad</title>${link}<guid>b</guid><pubDate a="b"/></item>`,
      );
      assert.deepEqual(others, [bad]);
    });

    test("link: only that story is left out", async () => {
      const { others } = await collect(
        `<item><title>Bad</title><link a="b"/><guid>b</guid></item>`,
      );
      assert.deepEqual(others, []);
    });

    test("title: the story is stored without a title", async () => {
      const { others } = await collect(`<item><title a="b"/>${link}<guid>b</guid></item>`);
      assert.deepEqual(others, [{ ...bad, title: null }]);
    });

    test("guid: the story is stored without a guid", async () => {
      const { others } = await collect(`<item><title>Bad</title>${link}<guid a="b"/></item>`);
      assert.deepEqual(others, [{ ...bad, guid: null }]);
    });

    test("title of the feed: synced, and a stored title stays", async () => {
      assert.equal((await collect("", `<title a="b"/>`)).title, null);
      assert.equal((await collect("")).title, "News");
      assert.equal((await collect("", `<title a="b"/>`)).title, "News");
    });
  });

  test("an undated story whose link has half a character is left out, the rest is stored", async () => {
    const url = "https://feeds.example/rss";
    const xml = `<rss version="2.0"><channel><title>News</title>
      <item><title>Bad</title><link>https://news.example/a&#xD800;b</link></item>
      <item><title>Good</title><link>https://news.example/good</link></item></channel></rss>`;
    await syncFeed(app, url, () => parseFeedXml(xml));
    const feed = await app.prisma.feed.findUniqueOrThrow({
      where: { url },
      include: { items: true },
    });
    assert.notEqual(feed.updatedAt.getTime(), NEVER_SYNCED.getTime(), "the feed is synced");
    assert.deepEqual(
      feed.items.map((item) => item.title),
      ["Good"],
    );
  });

  test("half a character in the title of the feed: synced, and a stored title stays", async () => {
    const url = "https://feeds.example/rss";
    const collect = async (title: string) => {
      const xml = `<rss version="2.0"><channel><title>${title}</title>
        <item><title>Good</title><link>https://news.example/good</link></item></channel></rss>`;
      await syncFeed(app, url, () => parseFeedXml(xml));
      return app.prisma.feed.findUniqueOrThrow({ where: { url }, include: { items: true } });
    };

    const first = await collect("Ne&#xD800;ws");
    assert.equal(first.title, null, "an unreadable title counts as missing");
    assert.notEqual(first.updatedAt.getTime(), NEVER_SYNCED.getTime(), "the feed is synced");
    assert.equal(first.items.length, 1);

    assert.equal((await collect("News 😀")).title, "News 😀");
    await app.prisma.feed.update({ where: { url }, data: { updatedAt: NEVER_SYNCED } });
    const later = await collect("Ne&#xD800;ws");
    assert.equal(later.title, "News 😀", "the stored title stays");
    assert.notEqual(later.updatedAt.getTime(), NEVER_SYNCED.getTime(), "the time is updated");
  });

  test("half a character in the title, guid and text of every story: all are stored", async () => {
    const url = "https://feeds.example/rss";
    const story = (n: number) => `<item><title>a&#xD800;b</title><guid>g&#xDC00;</guid>
      <link>https://news.example/${n}</link><description>t&#xD800;</description></item>`;
    const xml = `<rss version="2.0"><channel><title>News</title>${story(1)}${story(2)}
      </channel></rss>`;
    await syncFeed(app, url, () => parseFeedXml(xml));
    const feed = await app.prisma.feed.findUniqueOrThrow({
      where: { url },
      include: { items: { orderBy: { link: "asc" } } },
    });
    assert.notEqual(feed.updatedAt.getTime(), NEVER_SYNCED.getTime(), "the feed is synced");
    assert.deepEqual(
      feed.items.map(({ link, title, guid, content }) => ({ link, title, guid, content })),
      [1, 2].map((n) => ({
        link: `https://news.example/${n}`,
        title: null,
        guid: null,
        content: null,
      })),
    );
  });

  test("half a character written twice escaped, or as an HTML entity, is stored as text", async () => {
    const url = "https://feeds.example/rss";
    // Still plain letters after the XML is read: the HTML parser is what turns them into characters
    const xml = `<rss version="2.0"><channel><title>News</title>
      <item><title>One</title><link>https://news.example/1</link>
        <description>a&amp;#xD800;b &amp;#55296; &amp;#xDC00; 😀</description></item>
      <item><title>Two</title><link>https://news.example/2</link>
        <description>a&amp;amp;#xD800;b</description></item></channel></rss>`;
    await syncFeed(app, url, () => parseFeedXml(xml));
    const feed = await app.prisma.feed.findUniqueOrThrow({
      where: { url },
      include: { items: { orderBy: { link: "asc" } } },
    });
    assert.deepEqual(
      feed.items.map((item) => item.content),
      ["<p>a\uFFFDb \uFFFD \uFFFD 😀</p>", "<p>a&amp;#xD800;b</p>"],
    );
  });

  test("only the newest `keep` items of a large feed are written, undated ones last", () => {
    const keep = 10;
    const many = items("big", keep * 3, new Date(Date.UTC(2026, 11, 1)));
    const undated = { link: "https://example.com/undated", title: "No date" };
    // Shuffled input: the feed's own order must not decide what is kept
    const input = [
      undated,
      ...many
        .slice()
        .reverse()
        .filter((_, n) => n % 2),
      ...many,
    ];

    const noCutoff = new Date(0); // this test is about `keep`; the age cutoff has its own test
    const kept = toItemData({ items: input }, keep, noCutoff);

    assert.deepEqual(
      kept.map((i) => i.link),
      many
        .slice(-keep)
        .reverse()
        .map((i) => i.link),
    );
    assert.deepEqual(
      toItemData({ items: [undated, ...many.slice(0, 2)] }, keep, noCutoff).map((i) => i.link),
      [many[1]?.link, many[0]?.link, undated.link],
    );
  });

  test("an item dated before the cutoff is not written; one exactly at it and an undated one are", () => {
    const cutoff = new Date(Date.UTC(2026, 11, 10, 12, 0, 0));
    const at = (ms: number) => new Date(cutoff.getTime() + ms).toUTCString();
    const kept = toItemData(
      {
        items: [
          { link: "https://example.com/before", pubDate: at(-1000) }, // RFC 822: whole seconds
          { link: "https://example.com/at", pubDate: at(0) },
          { link: "https://example.com/after", pubDate: at(1000) },
          { link: "https://example.com/undated" },
        ],
      },
      10,
      cutoff,
    );
    assert.deepEqual(
      kept.map((i) => i.link),
      ["https://example.com/after", "https://example.com/at", "https://example.com/undated"],
    );
  });

  test("a refresh deletes stored news older than FEEDS_MAX_AGE_DAYS and does not store old news", async (t) => {
    const url = app.config.DEFAULT_FEED_URL;
    assert.ok(url);
    const now = Date.now();
    const maxAgeMs = app.config.FEEDS_MAX_AGE_DAYS * DAY_MS;
    const expired = new Date(now - maxAgeMs - DAY_MS);
    const kept = new Date(now - maxAgeMs / 2);
    const feed = await app.prisma.feed.create({ data: { url } });
    await app.prisma.feedItem.createMany({
      data: [
        { feedId: feed.id, link: "https://example.com/expired", pubDate: expired },
        { feedId: feed.id, link: "https://example.com/kept", pubDate: kept },
        // Undated items age from when they were stored. A refresh writes `pubDate: null`;
        // a row created without the field has none at all: MongoDB tells the two apart
        { feedId: feed.id, link: "https://example.com/unset-expired", createdAt: expired },
        { feedId: feed.id, link: "https://example.com/unset-kept", createdAt: kept },
        {
          feedId: feed.id,
          link: "https://example.com/null-expired",
          pubDate: null,
          createdAt: expired,
        },
        { feedId: feed.id, link: "https://example.com/null-kept", pubDate: null, createdAt: kept },
      ],
    });
    // Another feed's old items are not this refresh's business
    const other = await app.prisma.feed.create({ data: { url: "https://other.example/rss" } });
    await app.prisma.feedItem.create({
      data: { feedId: other.id, link: "https://example.com/other", pubDate: expired },
    });
    const { parse } = fakeParser(() => ({
      items: [
        { link: "https://example.com/new", pubDate: new Date(now - HOUR_MS).toUTCString() },
        { link: "https://example.com/new-undated" }, // written now with `pubDate: null`: kept
        { link: "https://example.com/old-in-source", pubDate: expired.toUTCString() },
      ],
    }));
    const info = t.mock.method(app.log, "info");

    await createFeedRefresher(app, { parse, now: () => now }).syncOnce(url);

    const left = await app.prisma.feedItem.findMany({ where: { feedId: feed.id } });
    assert.deepEqual(left.map((i) => i.link).sort(), [
      "https://example.com/kept",
      "https://example.com/new",
      "https://example.com/new-undated",
      "https://example.com/null-kept",
      "https://example.com/unset-kept",
    ]);
    assert.equal(await app.prisma.feedItem.count({ where: { feedId: other.id } }), 1);
    const synced = info.mock.calls.find((call) => call.arguments[1] === "feed: synced");
    assert.ok(synced, "the sync is logged");
    assert.deepEqual(
      { ...(synced.arguments[0] as object) },
      { url, parsed: 2, failed: 0, expired: 3, pruned: 0 },
    );
  });

  test("an expired undated item the source keeps listing is not served again as new", async () => {
    const url = app.config.DEFAULT_FEED_URL;
    assert.ok(url);
    const link = "https://example.com/evergreen";
    let listed = true;
    const { parse } = fakeParser(() => ({ items: listed ? [{ link, title: "No date" }] : [] }));
    // Real clock, as in production: a row stored again would get `createdAt` = now and be served
    const refresher = createFeedRefresher(app, { parse });
    const servedTitles = async () => (await readStoredFeed(app, url))?.items.map((i) => i.title);

    await refresher.syncOnce(url);
    assert.deepEqual(await servedTitles(), ["No date"]);
    // First stored a day past the window ago
    const storedAt = new Date(Date.now() - (app.config.FEEDS_MAX_AGE_DAYS + 1) * DAY_MS);
    await app.prisma.feedItem.updateMany({ where: { link }, data: { createdAt: storedAt } });
    const first = await app.prisma.feedItem.findFirstOrThrow({ where: { link } });

    // Still listed: two refreshes must neither serve it nor store it again as new
    await refresher.syncOnce(url);
    await refresher.syncOnce(url);
    assert.deepEqual(await servedTitles(), []);
    const kept = await app.prisma.feedItem.findFirstOrThrow({ where: { link } });
    assert.equal(kept.id, first.id);
    assert.equal(kept.createdAt.getTime(), storedAt.getTime());

    // Once the source drops it, the row goes
    listed = false;
    await refresher.syncOnce(url);
    assert.equal(await app.prisma.feedItem.count({ where: { link } }), 0);
  });

  test("a source with only old news gives an empty feed, not old news", async () => {
    const url = app.config.DEFAULT_FEED_URL;
    assert.ok(url);
    const tooOld = new Date(Date.now() - (app.config.FEEDS_MAX_AGE_DAYS + 1) * DAY_MS);
    const { parse } = fakeParser(() => ({ items: items("stale", 2, tooOld) }));

    const response = await withAppRefresher(app, createFeedRefresher(app, { parse }), () =>
      app.inject({ method: "GET", url: "/api/feed" }),
    );

    assert.equal(response.statusCode, 200);
    assert.deepEqual((response.json() as { items: unknown[] }).items, []);
    assert.equal(await app.prisma.feedItem.count(), 0);
  });

  test("parallel first reads of one feed share one fetch", HANG_GUARD, async () => {
    // The run's first source: the run asks for it at once, while the first read still holds it
    const [url] = allowedFeedUrls(app.config);
    assert.ok(url);
    const { opened, release } = gate();
    const { parse, calls } = fakeParser(async () => {
      await opened;
      return { items: items("first", 3, recent()) };
    });
    const refresher = createFeedRefresher(app, { parse });

    const first = refresher.syncOnce(url);
    const second = refresher.syncOnce(url);
    assert.equal(first, second);
    const run = refresher.refreshAll(); // the boot-time run joins the same sync for this URL
    release();
    await Promise.all([first, second, run]);

    assert.equal(calls.get(url), 1);
    assert.equal(await app.prisma.feedItem.count(), allowedFeedUrls(app.config).size * 3);
  });

  test("idle() stops waiting after its limit when a source hangs", HANG_GUARD, async () => {
    const limitMs = 50;
    const { parse } = fakeParser(() => new Promise<ParsedFeed>(() => {}));
    const refresher = createFeedRefresher(app, { parse });
    void refresher.refreshAll();
    const startedAt = performance.now();
    await refresher.idle(limitMs);
    const waited = performance.now() - startedAt;
    assert.ok(waited >= limitMs - 5, `waited ${waited} ms`); // timer slack
    assert.ok(waited < limitMs * 10, `waited ${waited} ms`);
  });

  test(
    "idle() resolves as soon as the refresh ends, long before its limit",
    HANG_GUARD,
    async () => {
      const { opened, release } = gate();
      const { parse } = fakeParser(async () => {
        await opened;
        throw notFound();
      });
      const refresher = createFeedRefresher(app, { parse });
      void refresher.refreshAll();
      let idle = false;
      // A limit past the test timeout: if idle() waited for its limit, the test would time out
      const waiting = refresher.idle(HANG_GUARD.timeout * 2).then(() => {
        idle = true;
      });
      await delay(SETTLE_MS);
      assert.equal(idle, false); // still waiting for the held fetch
      release();
      await waiting;
    },
  );

  test(
    "a first read waits for the boot-time sync that has written the feed but no items yet",
    HANG_GUARD,
    async () => {
      const url = app.config.DEFAULT_FEED_URL;
      assert.ok(url);
      // Emulates the short window in syncFeed between the Feed row write and the first item
      await app.prisma.feed.create({ data: { url, updatedAt: NEVER_SYNCED } });
      const { opened, release } = gate();
      const { parse } = fakeParser(async () => {
        await opened;
        return { items: items("boot", 2, recent()) };
      });
      const refresher = createFeedRefresher(app, { parse });
      // Release the fetch only once the request has seen the empty row and joined the sync, so
      // the test cannot pass by reading after the sync has already finished
      const joined = gate();
      const watched: FeedRefresher = {
        ...refresher,
        syncOnce: (syncUrl) => {
          joined.release();
          return refresher.syncOnce(syncUrl);
        },
      };
      const sync = refresher.syncOnce(url); // the boot-time run, already fetching
      const response = await withAppRefresher(app, watched, async () => {
        const pending = app.inject({ method: "GET", url: "/api/feed" });
        // A request that does not join answers at once (empty): then release anyway and fail below
        await Promise.race([joined.opened, pending]);
        release();
        return pending;
      });
      await sync;

      assert.equal(response.statusCode, 200);
      const body = response.json() as { items: Array<{ title: string }> };
      assert.deepEqual(
        body.items.map((i) => i.title),
        ["boot 1", "boot 0"],
      );
    },
  );

  test("a synced feed with no items waits while it is being refreshed", HANG_GUARD, async () => {
    const url = app.config.DEFAULT_FEED_URL;
    assert.ok(url);
    await app.prisma.feed.create({ data: { url } }); // synced earlier, no items then
    const { opened, release } = gate();
    const { parse } = fakeParser(async () => {
      await opened;
      return { items: items("later", 1, recent()) };
    });
    const refresher = createFeedRefresher(app, { parse });
    const asked = gate();
    const watched: FeedRefresher = {
      ...refresher,
      isSyncing: (syncUrl) => {
        asked.release();
        return refresher.isSyncing(syncUrl);
      },
    };
    const sync = refresher.syncOnce(url);
    const response = await withAppRefresher(app, watched, async () => {
      const pending = app.inject({ method: "GET", url: "/api/feed" });
      await Promise.race([asked.opened, pending]);
      release();
      return pending;
    });
    await sync;

    const body = response.json() as { items: Array<{ title: string }> };
    assert.deepEqual(
      body.items.map((i) => i.title),
      ["later 0"],
    );
  });

  test("a fetch without a title keeps the stored one and still marks the feed refreshed", async () => {
    const url = app.config.DEFAULT_FEED_URL;
    assert.ok(url);
    const created = await app.prisma.feed.create({ data: { url, title: "Hacker News" } });
    const before = await app.prisma.feed.update({
      where: { id: created.id },
      data: { updatedAt: new Date(Date.UTC(2025, 9, 5)) },
    });
    const { parse } = fakeParser(() => ({
      items: items("untitled", 1, recent()),
    }));

    await createFeedRefresher(app, { parse }).syncOnce(url);

    const stored = await app.prisma.feed.findUniqueOrThrow({ where: { url } });
    assert.equal(stored.title, "Hacker News");
    assert.ok(stored.updatedAt.getTime() > before.updatedAt.getTime());
  });

  test("a feed row whose first sync failed is synced by the next read, or answers 502", async () => {
    const url = app.config.DEFAULT_FEED_URL;
    assert.ok(url);
    // What a first sync that stored nothing leaves behind
    await app.prisma.feed.create({ data: { url, updatedAt: NEVER_SYNCED } });

    const down = fakeParser(() =>
      // An upstream failure the retry does not repeat (4xx), so the test stays fast
      Promise.reject(Object.assign(new UpstreamError("upstream down"), { statusCode: 404 })),
    );
    const failed = await withAppRefresher(
      app,
      createFeedRefresher(app, { parse: down.parse }),
      () => app.inject({ method: "GET", url: "/api/feed" }),
    );
    assert.equal(failed.statusCode, 502); // not an empty 200 that looks like a real feed

    const up = fakeParser(() => ({ items: items("retry", 1, recent()) }));
    const recovered = await withAppRefresher(
      app,
      createFeedRefresher(app, { parse: up.parse }),
      () => app.inject({ method: "GET", url: "/api/feed" }),
    );
    assert.equal(recovered.statusCode, 200);
    const body = recovered.json() as { items: Array<{ title: string }> };
    assert.deepEqual(
      body.items.map((i) => i.title),
      ["retry 0"],
    );
  });

  test("a sync that stores no item fails and leaves the feed stale", async () => {
    const url = app.config.DEFAULT_FEED_URL;
    assert.ok(url);
    await app.prisma.feed.create({ data: { url, title: "Hacker News" } });
    // A real write failure, no mock: MongoDB refuses a document over its size limit
    const tooLarge = "x".repeat(MONGO_MAX_DOCUMENT_BYTES + 1);
    const { parse } = fakeParser(() => ({
      items: items("down", 2, recent()).map((item) => ({
        ...item,
        title: tooLarge,
      })),
    }));

    const refresher = createFeedRefresher(app, { parse });
    const before = await app.prisma.feed.findUniqueOrThrow({ where: { url } });

    await assert.rejects(refresher.syncOnce(url), /could be stored/);

    const stored = await app.prisma.feed.findUniqueOrThrow({ where: { url } });
    assert.equal(stored.title, "Hacker News");
    // Not stamped as refreshed: the stale check still sees the last good sync
    assert.equal(stored.updatedAt.getTime(), before.updatedAt.getTime());
    assert.equal(await app.prisma.feedItem.count(), 0);

    // A first-ever sync that fails the same way leaves a row that reads as stale, not fresh
    const newUrl = "https://example.com/new-feed.xml";
    await assert.rejects(refresher.syncOnce(newUrl), /could be stored/);
    const created = await app.prisma.feed.findUniqueOrThrow({ where: { url: newUrl } });
    // A fresh refresher (no cooldown) with a fast-failing parser: only the stale verdict matters
    const retry = createFeedRefresher(app, {
      parse: fakeParser(() => Promise.reject(notFound())).parse,
    });
    assert.equal(retry.refreshIfStale(created.updatedAt), true);
    await retry.idle();
  });

  test("refreshAll skips a broken item date and goes on when one source fails", async () => {
    const broken = "https://broken.example/rss";
    const working = "https://working.example/rss";
    const sources = [broken, working];
    const withSources = await createTestAppWithSources(sources);
    try {
      const { parse } = fakeParser((url) => {
        if (url === broken) throw notFound();
        return {
          items: [
            { link: "https://example.com/ok", title: "Ok", pubDate: "not a date" },
            { title: "No link is skipped" },
          ],
        };
      });

      const results = await createFeedRefresher(withSources, { parse }).refreshAll();

      assert.deepEqual(
        results,
        [...allowedFeedUrls(withSources.config)].map((url) => ({ url, ok: url !== broken })),
      );
      assert.equal(results.length, sources.length + 1); // the two sources and the default
      const stored = await withSources.prisma.feed.findUniqueOrThrow({
        where: { url: working },
        include: { items: true },
      });
      assert.equal(stored.items.length, 1);
      assert.equal(stored.items[0]?.pubDate, null);
      assert.equal(await withSources.prisma.feed.count({ where: { url: broken } }), 0);
    } finally {
      await closeTestApp(withSources);
    }
  });

  test("two stale reads at once start one refresh; a failed one is not retried before the window", async () => {
    let clock = Date.now();
    const { opened, release } = gate();
    const { parse, calls } = fakeParser(async () => {
      await opened;
      throw notFound();
    });
    const refresher = createFeedRefresher(app, { parse, now: () => clock });
    const staleMs = (app.config.FEEDS_STALE_MINUTES + 1) * MINUTE_MS;
    const stale = new Date(clock - staleMs);
    const fresh = new Date(clock);

    assert.equal(refresher.refreshIfStale(fresh), false);
    assert.equal(refresher.refreshIfStale(stale), true);
    assert.equal(refresher.refreshIfStale(stale), false);
    assert.equal(refresher.refreshAll(), refresher.refreshAll());

    release();
    await refresher.idle();
    // One run: each source asked once (a 4xx is not retried)
    const sourceCount = allowedFeedUrls(app.config).size;
    assert.deepEqual(
      [...calls.values()],
      Array.from({ length: sourceCount }, () => 1),
    );

    // The source failed, so the feed is still stale; the next try waits for the window
    assert.equal(refresher.refreshIfStale(stale), false);
    clock += staleMs;
    assert.equal(refresher.refreshIfStale(stale), true);
    await refresher.idle();
  });
});

describe("Feed schedule", () => {
  test("the app is ready while the first refresh still hangs", HANG_GUARD, async () => {
    let started = 0;
    const bare = Fastify({ logger: false });
    const scheduleConfig = {
      CRON_ENABLE: "true",
      CRON_FEEDS_SCHEDULE: "*/10 * * * *",
      CRON_TZ: "UTC",
    } satisfies Pick<FastifyInstance["config"], "CRON_ENABLE" | "CRON_FEEDS_SCHEDULE" | "CRON_TZ">;
    // The only cast here: the schedule plugin reads just these keys
    bare.decorate("config", scheduleConfig as FastifyInstance["config"]);
    await bare.register(
      fp(
        async (instance) => {
          instance.decorate("feedRefresher", {
            refreshAll: () => {
              started += 1;
              return new Promise(() => {}); // a source that never answers
            },
            syncOnce: async () => {},
            forceSync: async () => {},
            isSyncing: () => false,
            refreshIfStale: () => false,
            idle: async () => {},
            close: () => {},
          });
        },
        { name: "feed" },
      ),
    );
    await bare.register(schedulePlugin);
    try {
      await bare.ready();
      assert.equal(started, 1);
    } finally {
      await bare.close();
    }
  });
});
