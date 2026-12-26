import { strict as assert } from "node:assert";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { ARTICLE_CACHE_MAX_CHARS, fitsArticleCache } from "../src/modules/feed/articleCache.js";
import {
  allowLocal,
  appWith,
  type Site,
  seedItem,
  signIn,
  startSite,
  strict,
  waitForRequests,
} from "./article-site.js";
import { closeTestApp, DAY_MS, stubQuery } from "./setup.js";

// A parsed article is kept for a while and parsed once for readers who open it at the same
// time: parsing blocks the server, so `/api/bid` waited for it

/** Long enough that no test here reaches it, unless it waits for it on purpose. */
const LONG_CACHE_MS = "600000";
/** Long enough for the second read to finish its lookup on a busy machine. */
const SHORT_CACHE_MS = 1000;
/** Requests for one story that arrive while its page is still loading. */
const AT_ONCE = 3;
/** One more than the 20 stories the cache keeps: a literal, so a changed limit fails here. */
const KEYS_PLUS_ONE = 21;
/** Text long enough that the parsed article is over the size the cache keeps. */
const HUGE_TEXT_CHARS = 300_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** `inject` starts only when awaited or chained; this starts it now and never rejects. */
const started = (reply: Promise<LightMyRequestResponse>) =>
  reply.then(
    (res) => res,
    (err: unknown) => err,
  );

function statusOf(res: unknown): number {
  assert.ok(!(res instanceof Error), String(res));
  return (res as LightMyRequestResponse).statusCode;
}

describe("article cache, kept for a while", () => {
  let app: FastifyInstance;
  let site: Site;

  before(async () => {
    app = await appWith({ ARTICLE_CACHE_MS: LONG_CACHE_MS });
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.feedItem.deleteMany();
    await app.prisma.feed.deleteMany();
    site = await startSite();
    allowLocal(app);
  });
  afterEach(async () => {
    strict(app);
    site.release();
    await site.close();
  });

  const read = (id: string) => app.inject({ method: "GET", url: `/api/article/${id}` });

  test("a story read twice is fetched once, and both readers get the same article", async () => {
    const id = await seedItem(app, `${site.origin}/twice`);
    const first = await read(id);
    const second = await read(id);
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    assert.deepEqual(second.json(), first.json());
    assert.equal(site.paths.length, 1, "the second read comes from the cache");
  });

  test("a failed fetch is not kept: the next read fetches again and can succeed", async () => {
    await site.close();
    let failNext = true;
    site = await startSite((_req, res) => {
      if (failNext) {
        failNext = false;
        res.writeHead(500).end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body><article><p>Back again.</p></article></body></html>");
    });
    const id = await seedItem(app, `${site.origin}/flaky`);
    assert.equal((await read(id)).statusCode, 502);
    assert.equal((await read(id)).statusCode, 200);
    assert.equal(site.paths.length, 2);
  });

  test("a story that is no longer served → 404 even while its article is kept", async () => {
    const id = await seedItem(app, `${site.origin}/expiring`);
    assert.equal((await read(id)).statusCode, 200);
    const expired = new Date(Date.now() - (app.config.FEEDS_MAX_AGE_DAYS + 1) * DAY_MS);
    await app.prisma.feedItem.update({ where: { id }, data: { pubDate: expired } });
    assert.equal((await read(id)).statusCode, 404);
    await app.prisma.feedItem.delete({ where: { id } });
    assert.equal((await read(id)).statusCode, 404);
    assert.equal(site.paths.length, 1, "nothing is fetched for a 404");
  });

  test("the old route and the new one share the article of one link", async () => {
    const link = `${site.origin}/both-routes`;
    const id = await seedItem(app, link);
    const cookie = await signIn(app, "article-cache@example.com");
    assert.equal((await read(id)).statusCode, 200);
    const old = await app.inject({
      method: "GET",
      url: `/api/article?url=${encodeURIComponent(link)}`,
      headers: { cookie },
    });
    assert.equal(old.statusCode, 200);
    assert.equal(site.paths.length, 1);
  });

  test("one story more than the cache keeps pushes out the oldest one only", async () => {
    const ids: string[] = [];
    for (let i = 0; i < KEYS_PLUS_ONE; i += 1) {
      ids.push(await seedItem(app, `${site.origin}/story-${i}`));
    }
    for (const id of ids) assert.equal((await read(id)).statusCode, 200);
    assert.equal((await read(ids[KEYS_PLUS_ONE - 1] ?? "")).statusCode, 200);
    assert.equal(site.paths.length, KEYS_PLUS_ONE, "the newest is still kept");
    assert.equal((await read(ids[1] ?? "")).statusCode, 200);
    assert.equal(site.paths.length, KEYS_PLUS_ONE, "the second oldest is still kept");
    assert.equal((await read(ids[0] ?? "")).statusCode, 200);
    assert.equal(site.paths.length, KEYS_PLUS_ONE + 1, "the oldest was pushed out");
  });

  test("an article over the size the cache keeps is served on every read, fetched each time", async () => {
    await site.close();
    const text = "word ".repeat(HUGE_TEXT_CHARS / 5);
    site = await startSite((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<html><body><article><p>${text}</p></article></body></html>`);
    });
    const id = await seedItem(app, `${site.origin}/huge`);
    assert.equal((await read(id)).statusCode, 200);
    assert.equal((await read(id)).statusCode, 200);
    assert.equal(site.paths.length, 2);
  });

  test("a story with small text but a huge description is not kept either", async () => {
    await site.close();
    const description = "d".repeat(HUGE_TEXT_CHARS * 2);
    site = await startSite((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<html><head><meta name="description" content="${description}"></head>` +
          "<body><article><p>Short story.</p></article></body></html>",
      );
    });
    const id = await seedItem(app, `${site.origin}/huge-description`);
    assert.equal((await read(id)).statusCode, 200);
    assert.equal((await read(id)).statusCode, 200);
    assert.equal(site.paths.length, 2);
  });
});

describe("article cache, time and readers at once", () => {
  let app: FastifyInstance | undefined;
  let site: Site;
  let restoreLookup: (() => void) | undefined;

  beforeEach(async () => {
    site = await startSite();
  });
  afterEach(async () => {
    restoreLookup?.();
    restoreLookup = undefined;
    if (app) {
      strict(app);
      await closeTestApp(app);
      app = undefined;
    }
    site.release();
    await site.close();
  });

  test("after the cache time the story is fetched again", async () => {
    app = await appWith({ ARTICLE_CACHE_MS: String(SHORT_CACHE_MS) });
    allowLocal(app);
    const id = await seedItem(app, `${site.origin}/ttl`);
    const read = () => app?.inject({ method: "GET", url: `/api/article/${id}` });
    assert.equal((await read())?.statusCode, 200);
    assert.equal((await read())?.statusCode, 200);
    assert.equal(site.paths.length, 1);
    await sleep(SHORT_CACHE_MS + 50);
    assert.equal((await read())?.statusCode, 200);
    assert.equal(site.paths.length, 2);
  });

  /**
   * Starts `AT_ONCE` reads of one story while the site holds its answer, and returns them once
   * every read has passed the item lookup, so all of them are waiting on the page.
   */
  async function readsAtOnce(target: FastifyInstance, id: string): Promise<Promise<unknown>[]> {
    const delegate = target.prisma.feedItem;
    const findFirst = delegate.findFirst.bind(delegate);
    let lookups = 0;
    restoreLookup = stubQuery(
      delegate,
      "findFirst",
      async (...args: Parameters<typeof findFirst>) => {
        const found = await findFirst(...args);
        lookups += 1;
        return found;
      },
    );
    site.hold();
    const reads = Array.from({ length: AT_ONCE }, () =>
      started(target.inject({ method: "GET", url: `/api/article/${id}` })),
    );
    const end = Date.now() + 2000;
    while (lookups < AT_ONCE) {
      if (Date.now() > end) throw new Error(`${lookups} of ${AT_ONCE} lookups finished`);
      await sleep(5);
    }
    await new Promise((resolve) => setImmediate(resolve));
    return reads;
  }

  test(`${AT_ONCE} readers at once share one fetch and one slot of the cap`, async () => {
    app = await appWith({ ARTICLE_CACHE_MS: "0", ARTICLE_MAX_IN_FLIGHT: "1" });
    allowLocal(app);
    const id = await seedItem(app, `${site.origin}/at-once`);
    const reads = await readsAtOnce(app, id);
    await waitForRequests(site, 1);
    site.release();
    const replies = await Promise.all(reads);
    assert.deepEqual(replies.map(statusOf), Array(AT_ONCE).fill(200));
    const bodies = replies.map((res) => (res as LightMyRequestResponse).json());
    for (const body of bodies) assert.deepEqual(body, bodies[0]);
    assert.equal(site.paths.length, 1);
  });

  test(`${AT_ONCE} readers at once share one failure too`, async () => {
    await site.close();
    site = await startSite((_req, res) => {
      res.writeHead(500).end();
    });
    app = await appWith({ ARTICLE_CACHE_MS: "0", ARTICLE_MAX_IN_FLIGHT: "1" });
    allowLocal(app);
    const id = await seedItem(app, `${site.origin}/at-once-failing`);
    const reads = await readsAtOnce(app, id);
    await waitForRequests(site, 1);
    site.release();
    const replies = await Promise.all(reads);
    assert.deepEqual(replies.map(statusOf), Array(AT_ONCE).fill(502));
    assert.equal(site.paths.length, 1);
  });
});

test("an article of exactly the size limit is kept; one character more is not", () => {
  const url = "https://site.test/a";
  const html = "h".repeat(ARTICLE_CACHE_MAX_CHARS / 2);
  const content = "c".repeat(ARTICLE_CACHE_MAX_CHARS - html.length - url.length);
  const article = { url, html, content };
  assert.equal(fitsArticleCache(article), true);
  assert.equal(fitsArticleCache({ ...article, content: `${content}c` }), false);
  assert.equal(fitsArticleCache({ ...article, title: "t" }), false, "every field counts");
});
