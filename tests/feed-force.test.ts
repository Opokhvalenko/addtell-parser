import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { createFeedRefresher, type FeedRefresher } from "../src/modules/feed/feedRefresh.js";
import { NEVER_SYNCED, type ParsedFeed } from "../src/modules/feed/feedService.js";
import { allowedFeedUrls } from "../src/modules/feed/sources.js";
import { UpstreamError } from "../src/utils/safe-fetch.js";
import { fakeParser, gate, HANG_GUARD, items, recent, withAppRefresher } from "./feed-helpers.js";
import { closeTestApp, createTestApp, createTestAppWithSources, MINUTE_MS } from "./setup.js";

// `GET /api/feed?force=1` (ABE-R70): the feed is fetched now instead of read from the database,
// at most once a minute per feed for all callers together, and `updatedAt` shows when.

const SECOND_SOURCE = "https://second.example/rss";
const PARALLEL_READERS = 20;
const LONG_AGO = new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 678));

type FeedBody = { url: string; updatedAt?: string; items: Array<{ title: string }> };

/** An upstream failure `withRetry` does not repeat (4xx), so failing tests stay fast. */
function sourceDown(): Error {
  return Object.assign(new UpstreamError("upstream down"), { statusCode: 404 });
}

let app: FastifyInstance;
let url: string;

/** A refresher with a clock the test moves and a source whose answer the test sets. */
function forcedApp(answer: (url: string) => ParsedFeed | Promise<ParsedFeed>) {
  const clock = { now: Date.now() };
  const { parse, calls } = fakeParser(answer);
  const refresher = createFeedRefresher(app, { parse, now: () => clock.now });
  return { clock, refresher, fetches: (source = url) => calls.get(source) ?? 0 };
}

const read = (query = "?force=1") => app.inject({ method: "GET", url: `/api/feed${query}` });

/** Stores the default feed as last synced long ago, with one item. */
async function storeOldFeed(): Promise<void> {
  const { id } = await app.prisma.feed.create({ data: { url, title: "Stored" } });
  await app.prisma.feed.update({ where: { id }, data: { updatedAt: LONG_AGO } });
  await app.prisma.feedItem.create({
    data: { feedId: id, link: "https://example.com/stored", title: "stored" },
  });
}

const titles = (body: FeedBody) => body.items.map((item) => item.title);

describe("GET /api/feed?force=1", () => {
  before(async () => {
    app = await createTestAppWithSources([SECOND_SOURCE]);
    url = app.config.DEFAULT_FEED_URL ?? "";
    assert.ok(url, "DEFAULT_FEED_URL is set for the tests");
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.feedItem.deleteMany();
    await app.prisma.feed.deleteMany();
  });

  test("fetches the feed now and says when it was collected", async () => {
    await storeOldFeed();
    const { refresher, fetches } = forcedApp(() => ({ items: items("new", 1, recent()) }));
    const calledAt = Date.now();

    const response = await withAppRefresher(app, refresher, () => read());

    assert.equal(response.statusCode, 200);
    const body = response.json<FeedBody>();
    assert.equal(fetches(), 1);
    assert.deepEqual(titles(body), ["new 0", "stored"]);
    const collectedAt = Date.parse(body.updatedAt ?? "");
    assert.ok(collectedAt >= calledAt && collectedAt <= Date.now(), `updatedAt ${body.updatedAt}`);
  });

  test("fetches again 60 000 ms after the last start, not at 59 999", async () => {
    let round = 0;
    const { clock, refresher, fetches } = forcedApp(() => {
      round += 1;
      return { items: items(`round${round}`, 1, recent()) };
    });
    await withAppRefresher(app, refresher, async () => {
      const first = (await read()).json<FeedBody>();
      clock.now += MINUTE_MS - 1;
      const inside = await read();
      assert.equal(inside.statusCode, 200);
      assert.deepEqual(inside.json<FeedBody>(), first);
      assert.equal(fetches(), 1);

      clock.now += 1;
      const next = (await read()).json<FeedBody>();
      assert.equal(fetches(), 2);
      assert.ok(titles(next).includes("round2 0"), titles(next).join());
      assert.notEqual(next.updatedAt, first.updatedAt);
    });
  });

  test("the minute counts from the start of the fetch, not from its end", HANG_GUARD, async () => {
    const held = gate();
    const { clock, refresher, fetches } = forcedApp(async () => {
      await held.opened;
      return { items: items("slow", 1, recent()) };
    });
    const slow = refresher.forceSync(url);
    clock.now += MINUTE_MS;
    held.release();
    await slow;
    await refresher.forceSync(url);
    assert.equal(fetches(), 2);
  });

  test("parallel callers share one fetch and get the same answer", HANG_GUARD, async () => {
    await storeOldFeed();
    const { refresher, fetches } = forcedApp(() => ({ items: items("new", 2, recent()) }));
    const bodies = await withAppRefresher(app, refresher, async () => {
      const answers = await Promise.all(Array.from({ length: PARALLEL_READERS }, () => read()));
      assert.deepEqual([...new Set(answers.map((answer) => answer.statusCode))], [200]);
      return answers.map((answer) => answer.body);
    });
    assert.equal(fetches(), 1);
    assert.equal(new Set(bodies).size, 1);
    assert.notEqual((JSON.parse(bodies[0] ?? "") as FeedBody).updatedAt, LONG_AGO.toISOString());
  });

  for (const [name, fails] of [
    ["waits for a cron sync that is running and gives its news", false],
    ["gives the stored news when the cron sync it waits for fails", true],
  ] as const) {
    test(name, HANG_GUARD, async () => {
      await storeOldFeed();
      const held = gate();
      const joined = gate();
      const { clock, refresher, fetches } = forcedApp(async () => {
        await held.opened;
        if (fails) throw sourceDown();
        return { items: items("cron", 1, recent()) };
      });
      const watched: FeedRefresher = {
        ...refresher,
        forceSync: (source) => {
          joined.release();
          return refresher.forceSync(source);
        },
      };
      const cron = refresher.syncOnce(url);
      // Past the minute: only the running sync can stop a second fetch
      clock.now += MINUTE_MS;
      const response = await withAppRefresher(app, watched, async () => {
        const pending = read();
        await Promise.race([joined.opened, pending]);
        held.release();
        return pending;
      });
      await cron.catch(() => undefined);

      assert.equal(response.statusCode, 200);
      assert.equal(fetches(), 1);
      const expected = fails ? ["stored"] : ["cron 0", "stored"];
      assert.deepEqual(titles(response.json<FeedBody>()), expected);
    });
  }

  test("a source that is down: stored news with their old time, and no new try for a minute", async () => {
    await storeOldFeed();
    const { clock, refresher, fetches } = forcedApp(() => Promise.reject(sourceDown()));
    await withAppRefresher(app, refresher, async () => {
      for (const step of [0, MINUTE_MS - 1]) {
        clock.now += step;
        const response = await read();
        assert.equal(response.statusCode, 200);
        const body = response.json<FeedBody>();
        assert.deepEqual(titles(body), ["stored"]);
        assert.equal(body.updatedAt, LONG_AGO.toISOString());
      }
      await refresher.idle();
      // The stored feed is stale: a stale check after the forced read would have fetched again
      assert.equal(fetches(), 1);
      assert.equal(fetches(SECOND_SOURCE), 0);
      clock.now += 1;
      await read();
      assert.equal(fetches(), 2);
    });
  });

  test("nothing stored and the source is down: 502, and again without a fetch inside the minute", async () => {
    const { refresher, fetches } = forcedApp(() => Promise.reject(sourceDown()));
    await withAppRefresher(app, refresher, async () => {
      for (const attempt of ["first", "inside the minute"]) {
        const response = await read();
        assert.equal(response.statusCode, 502, attempt);
        assert.deepEqual(response.json(), { error: "Bad Gateway", statusCode: 502 });
      }
      assert.equal(fetches(), 1);
      // A row left by a failed first sync is not a stored feed
      await app.prisma.feed.create({ data: { url, updatedAt: NEVER_SYNCED } });
      assert.equal((await read()).statusCode, 502);
      assert.equal(fetches(), 1);
    });
  });

  test("a plain first read is fetched inside the minute too", async () => {
    let down = true;
    const { refresher, fetches } = forcedApp(() => {
      if (down) throw sourceDown();
      return { items: items("back", 1, recent()) };
    });
    await withAppRefresher(app, refresher, async () => {
      assert.equal((await read()).statusCode, 502);
      down = false;
      const response = await read("");
      assert.equal(response.statusCode, 200);
      assert.deepEqual(titles(response.json<FeedBody>()), ["back 0"]);
      assert.equal(fetches(), 2);
    });
  });

  test("a synced feed with no news answers an empty list inside the minute", async () => {
    const { refresher, fetches } = forcedApp(() => ({ items: [] }));
    await withAppRefresher(app, refresher, async () => {
      for (let call = 0; call < 2; call += 1) {
        const response = await read();
        assert.equal(response.statusCode, 200);
        assert.deepEqual(titles(response.json<FeedBody>()), []);
      }
    });
    assert.equal(fetches(), 1);
  });

  test("the cron run skips a feed fetched less than a minute ago and refreshes the others", async () => {
    const { clock, refresher, fetches } = forcedApp(() => ({ items: items("n", 1, recent()) }));
    await refresher.forceSync(url);
    clock.now += MINUTE_MS - 1;
    assert.deepEqual(await refresher.refreshAll(), [{ url: SECOND_SOURCE, ok: true }]);
    assert.equal(fetches(), 1);
    clock.now += 1;
    const all = await refresher.refreshAll();
    assert.deepEqual(all, [{ url, ok: true }]);
    assert.equal(fetches(), 2);
    assert.equal(fetches(SECOND_SOURCE), 1);
  });

  test("a forced read right after the cron run does not fetch again", async () => {
    const { refresher, fetches } = forcedApp(() => ({ items: items("n", 1, recent()) }));
    await refresher.refreshAll();
    const response = await withAppRefresher(app, refresher, () => read());
    assert.equal(response.statusCode, 200);
    assert.equal(fetches(), 1);
  });

  test("a stale read inside the minute after a failure leaves the next stale read its refresh", async () => {
    const { clock, refresher, fetches } = forcedApp(() => Promise.reject(sourceDown()));
    for (const source of allowedFeedUrls(app.config)) {
      await assert.rejects(refresher.forceSync(source));
    }
    // Nothing to fetch yet, so this check must not start the wait of FEEDS_STALE_MINUTES
    assert.equal(refresher.refreshIfStale(LONG_AGO), false);
    clock.now += MINUTE_MS;
    assert.equal(refresher.refreshIfStale(LONG_AGO), true);
    await refresher.idle();
    assert.equal(fetches(), 2);
  });

  test("a forced read waits for the very first sync inside its minute", HANG_GUARD, async () => {
    const held = gate();
    const { refresher, fetches } = forcedApp(async () => {
      await held.opened;
      return { items: items("boot", 1, recent()) };
    });
    const boot = refresher.syncOnce(url);
    let forcedDone = false;
    const forced = refresher.forceSync(url).then(() => {
      forcedDone = true;
    });
    // One turn of the event loop: a call that does not join is over by now
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(forcedDone, false);
    held.release();
    await Promise.all([boot, forced]);
    assert.equal(fetches(), 1);
  });

  test("each feed has its own minute", async () => {
    const { refresher, fetches } = forcedApp(() => ({ items: items("n", 1, recent()) }));
    await withAppRefresher(app, refresher, async () => {
      await read();
      const second = await read(`?force=1&url=${encodeURIComponent(SECOND_SOURCE)}`);
      assert.equal(second.statusCode, 200);
      assert.equal(second.json<FeedBody>().url, SECOND_SOURCE);
    });
    assert.equal(fetches(), 1);
    assert.equal(fetches(SECOND_SOURCE), 1);
  });

  test("a feed that is not configured is refused without a fetch", async () => {
    const other = "https://not-configured.example/rss";
    assert.ok(!allowedFeedUrls(app.config).has(other));
    const { refresher, fetches } = forcedApp(() => ({ items: [] }));
    const response = await withAppRefresher(app, refresher, () =>
      read(`?force=1&url=${encodeURIComponent(other)}`),
    );
    assert.equal(response.statusCode, 400);
    assert.equal(fetches(other), 0);
    assert.equal(fetches(), 0);
  });

  for (const query of [
    "0",
    "true",
    "",
    "2",
    "01",
    "1%20",
    "%201",
    "１",
    "1&force=1",
    "1&force=0",
  ]) {
    test(`force=${query} is refused without a fetch`, async () => {
      await storeOldFeed();
      const { refresher, fetches } = forcedApp(() => ({ items: [] }));
      const response = await withAppRefresher(app, refresher, () =>
        read(`?force=${query === "１" ? encodeURIComponent(query) : query}`),
      );
      assert.equal(response.statusCode, 400);
      assert.equal(fetches(), 0);
    });
  }
});

describe("GET /api/feed without force", () => {
  before(async () => {
    app = await createTestApp();
    url = app.config.DEFAULT_FEED_URL ?? "";
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.feedItem.deleteMany();
    await app.prisma.feed.deleteMany();
  });

  test("serves the stored feed with the time it was collected, without a fetch", async () => {
    await storeOldFeed();
    const collectedAt = new Date(Date.now() - MINUTE_MS);
    await app.prisma.feed.update({ where: { url }, data: { updatedAt: collectedAt } });
    const { refresher, fetches } = forcedApp(() => ({ items: [] }));
    const response = await withAppRefresher(app, refresher, () => read(""));
    const body = response.json<FeedBody>();
    assert.equal(body.updatedAt, collectedAt.toISOString());
    assert.deepEqual(titles(body), ["stored"]);
    assert.equal(fetches(), 0);
  });

  test("leaves the time out while the first sync has stored only a part of the news", async () => {
    await storeOldFeed();
    await app.prisma.feed.update({ where: { url }, data: { updatedAt: NEVER_SYNCED } });
    const { refresher } = forcedApp(() => ({ items: [] }));
    const response = await withAppRefresher(app, refresher, async () => {
      const answer = await read("");
      await refresher.idle();
      return answer;
    });
    assert.equal(response.statusCode, 200);
    assert.ok(!("updatedAt" in response.json<FeedBody>()), response.body);
  });
});
