import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import {
  createFeedRefresher,
  type FeedRefresher,
  SHUTDOWN_WAIT_MS,
} from "../src/modules/feed/feedRefresh.js";
import type { FeedParser, ParsedFeed } from "../src/modules/feed/feedService.js";
import {
  classify,
  createLimiter,
  type FetchPage,
  LOOKUP_CONCURRENCY,
  LOOKUP_MAX_BYTES,
  type LookupContext,
  type LookupSummary,
  lookupStoryImages,
} from "../src/modules/feed/imageLookup.js";
import { type SafeFetchResult, UnsafeUrlError, UpstreamError } from "../src/utils/safe-fetch.js";
import {
  closeTestApp,
  createTestApp,
  createTestAppWithEnv,
  MINUTE_MS,
  stubQuery,
} from "./setup.js";

const LOOPBACK = "127.0.0.1";
const IMAGE = "https://cdn.example/a.jpg";
const FEED_URL = "https://feeds.example/rss";
const SHORT_TIMEOUT_MS = 300;
const KEEP_PER_FEED = 60;
const MANY_ROWS = 50;
const LOOKUPS_PER_RUN = 20;
const FETCH_DELAY_MS = 20;
const SETTLE_MS = 20;
const WAIT_LIMIT_MS = 3000;
const SHUTDOWN_SLACK_MS = 1000;
const PAST_HEAD_LIMIT_BYTES = LOOKUP_MAX_BYTES + 64 * 1024;
/** The contract's number, written out: a changed constant must fail these tests. */
const MAX_ATTEMPTS = 3;

const head = (tags: string) => `<html><head>${tags}</head><body></body></html>`;
const og = (content: string) => `<meta property="og:image" content="${content}">`;

let app: FastifyInstance;
let server: Server;
let base = "";
const hits = new Map<string, number>();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check: () => boolean): Promise<void> {
  const until = Date.now() + WAIT_LIMIT_MS;
  while (!check()) {
    if (Date.now() > until) throw new Error("waitFor: timed out");
    await sleep(SETTLE_MS);
  }
}

/** A promise the test opens itself, to hold a fake fetch. */
function gate() {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

function page(body: string, status = 200, contentType = "text/html"): SafeFetchResult {
  return { status, contentType, body, url: "https://news.example/story", truncated: false };
}

/** A fake fetch that counts calls and the peak of calls running at once. */
function countingFetch(answer: () => SafeFetchResult = () => page(head(""))) {
  const stats = { calls: 0, active: 0, peak: 0 };
  const fetchPage: FetchPage = async () => {
    stats.calls += 1;
    stats.active += 1;
    stats.peak = Math.max(stats.peak, stats.active);
    await sleep(FETCH_DELAY_MS);
    stats.active -= 1;
    return answer();
  };
  return { fetchPage, stats };
}

function context(now: Date, isClosing = () => false): LookupContext {
  return { now, limiter: createLimiter(LOOKUP_CONCURRENCY), isClosing };
}

/** A synced feed whose stories link to `links`, newest first, all pending. */
async function seed(links: string[], feedUrl = FEED_URL): Promise<void> {
  const feed = await app.prisma.feed.upsert({
    where: { url: feedUrl },
    update: {},
    create: { url: feedUrl, title: "Feed" },
  });
  const now = Date.now();
  await app.prisma.feedItem.createMany({
    data: links.map((link, n) => ({
      feedId: feed.id,
      link,
      title: `Story ${n}`,
      pubDate: new Date(now - (n + 1) * MINUTE_MS),
    })),
  });
}

async function row(link: string) {
  const found = await app.prisma.feedItem.findFirst({ where: { link } });
  assert.ok(found, link);
  return found;
}

const lookup = (now = new Date(), deps = {}, feedUrl = FEED_URL) =>
  lookupStoryImages(app, feedUrl, context(now), { timeoutMs: SHORT_TIMEOUT_MS, ...deps });

const pageLink = (path: string) => `${base}${path}`;
const parserOf =
  (feed: (url: string) => ParsedFeed): FeedParser =>
  async (_app, url) =>
    feed(url);
const storiesOf = (links: string[]): ParsedFeed => ({
  items: links.map((link, n) => ({
    link,
    title: `Story ${n}`,
    pubDate: new Date(Date.now() - (n + 1) * MINUTE_MS).toUTCString(),
  })),
});

/** The JSON of every log call whose message starts with `prefix`. */
function logLines(calls: readonly { arguments: readonly unknown[] }[], prefix: string): string[] {
  return calls
    .filter((call) => String(call.arguments[1]).startsWith(prefix))
    .map((call) => JSON.stringify(call.arguments));
}

function assertHostOnly(line: string, path: string, message: string): void {
  assert.ok(line.includes("news.example"), line);
  assert.ok(!line.includes(path), line);
  assert.ok(!line.includes(message), line);
}

describe("image lookup", () => {
  before(async () => {
    server = createServer((req, res) => {
      const path = req.url ?? "";
      hits.set(path, (hits.get(path) ?? 0) + 1);
      const html = (body: string, status = 200) => {
        res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
        res.end(body);
      };
      switch (path) {
        case "/p5":
          res.writeHead(302, { location: "/p5-final" });
          return res.end();
        case "/p5-final":
          return html(head(og(IMAGE)));
        case "/p6":
          return html(
            head(
              `${og("http://news.example/c.jpg")}<meta name="twitter:image" content="https://cdn.example/c.jpg">`,
            ),
          );
        case "/p7":
          return html(head(og("https://u:p@cdn.example/d.jpg")));
        case "/p8":
          return html(head(og("javascript:alert(1)")));
        case "/p9":
          return html(head(og(`https://cdn.example/${"a".repeat(2049 - 20)}`)));
        case "/p10":
          return html(head("<title>No picture</title>"));
        case "/p10-404":
          return html("gone", 404);
        case "/p10-410":
          return html("gone", 410);
        case "/p10-403":
          return html("no bots", 403);
        case "/p11-503":
          return html("busy", 503);
        case "/p11-429":
          return html("slow down", 429);
        case "/p11-408":
          return html("timeout", 408);
        case "/p11-slow":
          return; // never answers
        case "/p12":
          res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
          return res.end();
        case "/p12-private":
          res.writeHead(302, { location: "http://10.0.0.1/" });
          return res.end();
        case "/p13":
          // No </head> before the limit; the tag comes after it
          res.writeHead(200, { "content-type": "text/html" });
          res.write(`<html><head><script>${"x".repeat(PAST_HEAD_LIMIT_BYTES)}</script>`);
          return res.end(`${og(IMAGE)}</head>`);
        case "/p14":
          return html(head(og("https://cdn.example/i.jpg?a=1&amp;b=2")));
        case "/p17":
          res.writeHead(200, { "content-type": "application/pdf" });
          return res.end("%PDF-1.7");
        case "/p21":
          return res.end(head(og(IMAGE))); // no content-type header
        default:
          return html(head(""), 404);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
    base = `http://${LOOPBACK}:${(server.address() as AddressInfo).port}`;
    app = await createTestAppWithEnv({ FEEDS_KEEP_PER_FEED: String(KEEP_PER_FEED) });
    app.articleFetchOptions.isAllowedAddress = (address) => address === LOOPBACK;
  });
  after(async () => {
    delete app.articleFetchOptions.isAllowedAddress;
    await closeTestApp(app);
    server.closeAllConnections();
    server.close();
  });
  beforeEach(async () => {
    hits.clear();
    await app.prisma.feedItem.deleteMany();
    await app.prisma.feed.deleteMany();
  });

  describe("classify (the outcome table)", () => {
    const statuses: [number, string][] = [
      [408, "transient"],
      [425, "transient"],
      [429, "transient"],
      [500, "transient"],
      [503, "transient"],
      [401, "final"],
      [403, "final"],
      [404, "final"],
      [410, "final"],
      [301, "final"], // a redirect without Location reaches the lookup as a plain answer
    ];
    for (const [status, outcome] of statuses) {
      test(`${status} → ${outcome}`, () => {
        assert.equal(classify({ ok: true, page: page("", status) }).outcome, outcome);
      });
    }
    const errors: [string, unknown, string][] = [
      ["UnsafeUrlError", new UnsafeUrlError("Address is not allowed"), "final"],
      ["UpstreamError", new UpstreamError("Upstream timed out"), "transient"],
      ["ENOTFOUND", Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" }), "transient"],
      ["EAI_AGAIN", Object.assign(new Error("getaddrinfo"), { code: "EAI_AGAIN" }), "transient"],
      ["an unknown error", "boom", "transient"],
    ];
    for (const [name, error, outcome] of errors) {
      test(`${name} → ${outcome}`, () => {
        assert.equal(classify({ ok: false, error }).outcome, outcome);
      });
    }
    test("2xx without content-type and a tag → done", () => {
      assert.deepEqual(classify({ ok: true, page: page(head(og(IMAGE)), 200, "") }), {
        outcome: "done",
        image: IMAGE,
      });
    });
    test("2xx application/pdf → final", () => {
      assert.equal(classify({ ok: true, page: page("", 200, "application/pdf") }).outcome, "final");
    });
    test("2xx HTML without a valid tag → final", () => {
      assert.equal(classify({ ok: true, page: page(head(og("javascript:x"))) }).outcome, "final");
    });
  });

  test("pages through the real safeFetch: every row of the outcome table (AC 3)", async () => {
    const expected: [string, { image: string | null; attempts: number }][] = [
      ["/p5", { image: IMAGE, attempts: 1 }],
      ["/p6", { image: "https://cdn.example/c.jpg", attempts: 1 }],
      ["/p7", { image: null, attempts: MAX_ATTEMPTS }],
      ["/p8", { image: null, attempts: MAX_ATTEMPTS }],
      ["/p9", { image: null, attempts: MAX_ATTEMPTS }],
      ["/p10", { image: null, attempts: MAX_ATTEMPTS }],
      ["/p10-404", { image: null, attempts: MAX_ATTEMPTS }],
      ["/p10-410", { image: null, attempts: MAX_ATTEMPTS }],
      ["/p10-403", { image: null, attempts: MAX_ATTEMPTS }],
      ["/p11-503", { image: null, attempts: 1 }],
      ["/p11-429", { image: null, attempts: 1 }],
      ["/p11-408", { image: null, attempts: 1 }],
      ["/p11-slow", { image: null, attempts: 1 }],
      ["/p12", { image: null, attempts: MAX_ATTEMPTS }],
      ["/p12-private", { image: null, attempts: MAX_ATTEMPTS }],
      ["/p13", { image: null, attempts: MAX_ATTEMPTS }],
      ["/p14", { image: "https://cdn.example/i.jpg?a=1&b=2", attempts: 1 }],
      ["/p17", { image: null, attempts: MAX_ATTEMPTS }],
      ["/p21", { image: IMAGE, attempts: 1 }],
    ];
    // A refused connection and a name that never resolves: network and DNS errors
    const unreachable = [`http://${LOOPBACK}:1/story`, "http://story.invalid/x"];
    await seed([...expected.map(([path]) => pageLink(path)), ...unreachable]);
    const now = new Date();
    // 21 rows: over the default 20 per run, so the cap is raised for this case only
    const previous = app.config.FEED_IMAGE_LOOKUPS;
    app.config.FEED_IMAGE_LOOKUPS = expected.length + unreachable.length;
    let summary: LookupSummary;
    try {
      summary = await lookup(now);
    } finally {
      app.config.FEED_IMAGE_LOOKUPS = previous;
    }

    assert.equal(summary.tried, expected.length + unreachable.length);
    for (const [path, want] of expected) {
      const stored = await row(pageLink(path));
      assert.equal(stored.image, want.image, path);
      assert.equal(stored.imageAttempts, want.attempts, path);
      assert.equal(stored.imageCheckedAt?.getTime(), now.getTime(), path);
    }
    for (const link of unreachable) {
      assert.equal((await row(link)).imageAttempts, 1, link);
    }
  });

  test("the page fetch is bounded: stopAtHead, 512 KB, the lookup deadline (AC 3)", async () => {
    await seed([pageLink("/p10")]);
    const seen: Parameters<FetchPage>[1][] = [];
    await lookup(new Date(), {
      fetchPage: (async (_url, options) => {
        seen.push(options);
        return page(head(""));
      }) satisfies FetchPage,
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.stopAtHead, true);
    assert.equal(seen[0]?.maxBytes, LOOKUP_MAX_BYTES);
    assert.equal(seen[0]?.timeoutMs, SHORT_TIMEOUT_MS);
    assert.ok(seen[0]?.isAllowedAddress, "the app's fetch options are passed on");
  });

  test("the first /api/feed read never waits for the lookup (AC 4)", async () => {
    const original = app.feedRefresher;
    const held = gate();
    let called = false;
    const refresher = createFeedRefresher(app, {
      parse: parserOf(() => storiesOf(["https://news.example/first"])),
      lookupImages: (url, ctx) =>
        lookupStoryImages(app, url, ctx, {
          fetchPage: async () => {
            called = true;
            await held.opened;
            return page(head(og(IMAGE)));
          },
        }),
    });
    app.feedRefresher = refresher;
    try {
      // A deadline of its own: if the read waited for the held fetch, it would never answer
      const first = await Promise.race([
        app.inject({ method: "GET", url: "/api/feed" }),
        sleep(WAIT_LIMIT_MS).then(() => {
          throw new Error("the first read waited for the image lookup");
        }),
      ]);
      assert.equal(first.statusCode, 200);
      const items = first.json<{ items: Array<{ image: string | null }> }>().items;
      assert.equal(items.length, 1);
      assert.equal(items[0]?.image, null);
      await waitFor(() => called);

      held.open();
      await refresher.idle();
      const later = await app.inject({ method: "GET", url: "/api/feed" });
      const laterItems = later.json<{ items: Array<{ image: string | null }> }>().items;
      assert.equal(laterItems[0]?.image, IMAGE);
    } finally {
      held.open();
      app.feedRefresher = original;
    }
  });

  test("at most FEED_IMAGE_LOOKUPS pages per run, at most 3 at a time (AC 5)", async () => {
    const links = Array.from({ length: MANY_ROWS }, (_, n) => `https://news.example/${n}`);
    await seed(links);
    const { fetchPage, stats } = countingFetch();
    const summary = await lookup(new Date(), { fetchPage });
    assert.equal(stats.calls, LOOKUPS_PER_RUN);
    assert.equal(summary.tried, LOOKUPS_PER_RUN);
    assert.ok(stats.peak <= LOOKUP_CONCURRENCY, `peak ${stats.peak}`);
    assert.equal(stats.peak, LOOKUP_CONCURRENCY, "the limit is used, not just respected");
    // The newest ones first
    const tried = await app.prisma.feedItem.findMany({ where: { imageAttempts: { gt: 0 } } });
    assert.deepEqual(tried.map((item) => item.link).sort(), links.slice(0, LOOKUPS_PER_RUN).sort());
  });

  test("exactly FEED_IMAGE_LOOKUPS pending rows: all are fetched (AC 5, boundary)", async () => {
    await seed(Array.from({ length: LOOKUPS_PER_RUN }, (_, n) => `https://news.example/${n}`));
    const { fetchPage, stats } = countingFetch();
    await lookup(new Date(), { fetchPage });
    assert.equal(stats.calls, LOOKUPS_PER_RUN);
  });

  test("FEED_IMAGE_LOOKUPS=0 fetches nothing (AC 5)", async () => {
    await seed(["https://news.example/off"]);
    const { fetchPage, stats } = countingFetch();
    const previous = app.config.FEED_IMAGE_LOOKUPS;
    app.config.FEED_IMAGE_LOOKUPS = 0;
    try {
      await lookup(new Date(), { fetchPage });
    } finally {
      app.config.FEED_IMAGE_LOOKUPS = previous;
    }
    assert.equal(stats.calls, 0);
  });

  test("two feeds synced at once share one limit of 3 fetches (AC 5)", async () => {
    const feeds = ["https://a.example/rss", "https://b.example/rss"];
    const { fetchPage, stats } = countingFetch();
    const refresher = createFeedRefresher(app, {
      parse: parserOf((url) =>
        storiesOf(Array.from({ length: 10 }, (_, n) => `${url.replace("/rss", "")}/${n}`)),
      ),
      lookupImages: (url, ctx) => lookupStoryImages(app, url, ctx, { fetchPage }),
    });
    await Promise.all(feeds.map((url) => refresher.syncOnce(url)));
    await refresher.idle();
    assert.equal(stats.calls, 20);
    assert.ok(stats.peak <= LOOKUP_CONCURRENCY, `peak ${stats.peak}`);
  });

  test("transient failures are retried after 60 min, at most 3 times (AC 6)", async () => {
    const link = pageLink("/p11-503");
    await seed([link]);
    const t0 = Date.now();
    for (const minutes of [0, 30, 61, 122, 183]) {
      await lookup(new Date(t0 + minutes * MINUTE_MS));
    }
    assert.equal(hits.get("/p11-503"), MAX_ATTEMPTS);
    assert.equal((await row(link)).imageAttempts, MAX_ATTEMPTS);
  });

  test("the 60 min gate is inclusive: +59:59 waits, +60:00 fetches (AC 6, boundary)", async () => {
    const link = pageLink("/p11-503");
    await seed([link]);
    const t0 = Date.now();
    await lookup(new Date(t0));
    await lookup(new Date(t0 + 60 * MINUTE_MS - 1000));
    assert.equal(hits.get("/p11-503"), 1);
    await lookup(new Date(t0 + 60 * MINUTE_MS));
    assert.equal(hits.get("/p11-503"), 2);
  });

  test("a final outcome is never fetched again (AC 6)", async () => {
    const paths = ["/p7", "/p10", "/p12", "/p17"];
    await seed(paths.map(pageLink));
    const t0 = Date.now();
    for (const minutes of [0, 61, 122]) await lookup(new Date(t0 + minutes * MINUTE_MS));
    for (const path of paths) assert.equal(hits.get(path), 1, path);
  });

  test("a row pruned during its fetch: nothing written, nothing thrown (AC 7)", async () => {
    const link = "https://news.example/pruned";
    await seed([link]);
    const summary = await lookup(new Date(), {
      fetchPage: (async () => {
        await app.prisma.feedItem.deleteMany({ where: { link } });
        return page(head(og(IMAGE)));
      }) satisfies FetchPage,
    });
    assert.equal(summary.skippedPruned, 1);
    assert.equal(summary.found, 0);
    assert.equal(await app.prisma.feedItem.count({ where: { link } }), 0);
  });

  test("two lookups on the same row: one write wins, attempts grow by 1 (AC 7)", async () => {
    const link = "https://news.example/twice";
    await seed([link]);
    const held = gate();
    let calls = 0;
    const fetchPage: FetchPage = async () => {
      calls += 1;
      await held.opened;
      return page("busy", 503);
    };
    const now = new Date();
    const both = Promise.all([lookup(now, { fetchPage }), lookup(now, { fetchPage })]);
    await waitFor(() => calls === 2);
    held.open();
    const summaries: LookupSummary[] = await both;
    assert.equal((await row(link)).imageAttempts, 1);
    assert.equal(
      summaries.reduce((sum, s) => sum + s.skippedPruned, 0),
      1,
    );
  });

  test("an RSS image stored during the fetch is kept (AC 7)", async () => {
    const link = "https://news.example/rss-wins";
    const rssImage = "https://cdn.example/rss.jpg";
    await seed([link]);
    await lookup(new Date(), {
      fetchPage: (async () => {
        // As a re-sync with an RSS image would write it
        await app.prisma.feedItem.updateMany({ where: { link }, data: { image: rssImage } });
        return page(head(og(IMAGE)));
      }) satisfies FetchPage,
    });
    assert.equal((await row(link)).image, rssImage);
  });

  test("a failed write skips that story only; the run waits for all of them", async (t) => {
    const links = ["https://news.example/w0", "https://news.example/w1", "https://news.example/w2"];
    await seed(links);
    const debug = t.mock.method(app.log, "debug");
    const original = app.prisma.feedItem.updateMany.bind(app.prisma.feedItem);
    let writes = 0;
    const restore = stubQuery(
      app.prisma.feedItem,
      "updateMany",
      async (args: Parameters<typeof original>[0]) => {
        writes += 1;
        if (writes === 1) throw new Error(`database is down at ${links[0]}`);
        await sleep(FETCH_DELAY_MS);
        return original(args);
      },
    );
    try {
      const summary = await lookup(new Date(), {
        fetchPage: (async () => page(head(og(IMAGE)))) satisfies FetchPage,
      });
      assert.equal(summary.tried, links.length);
      assert.equal(summary.writeFailed, 1);
      assert.equal(summary.found, links.length - 1);
      // Every other write had landed by the time the run resolved
      assert.equal(await app.prisma.feedItem.count({ where: { image: IMAGE } }), links.length - 1);
      const [line] = logLines(debug.mock.calls, "feed image: write failed");
      assert.ok(line, "the failed write is logged");
      assertHostOnly(line, "/w0", "database is down");
    } finally {
      restore();
    }
    // The story whose write failed is still pending, untouched, and the next run gets it
    // Read all and filter here: `image: null` does not match a document that lacks the field
    const rows = await app.prisma.feedItem.findMany({ where: { link: { in: links } } });
    const missed = rows.find((item) => !item.image);
    assert.ok(missed);
    assert.equal(missed.imageAttempts, null);
    assert.equal(missed.imageCheckedAt, null);
    const next = await lookup(new Date(), {
      fetchPage: (async () => page(head(og(IMAGE)))) satisfies FetchPage,
    });
    assert.equal(next.found, 1);
    assert.equal((await row(missed.link)).image, IMAGE);
  });

  test("a page the parser cannot read is final, logged by host, and the run goes on", async (t) => {
    await seed(["https://news.example/bad", "https://news.example/good"]);
    const debug = t.mock.method(app.log, "debug");
    let calls = 0;
    const summary = await lookup(new Date(), {
      fetchPage: (async () => {
        calls += 1;
        if (calls > 1) return page(head(og(IMAGE)));
        // A body that throws when read stands in for a parser crash on hostile HTML
        return {
          status: 200,
          contentType: "text/html",
          url: "https://news.example/bad",
          truncated: false,
          get body(): string {
            throw new Error("parser broke at https://news.example/bad");
          },
        };
      }) satisfies FetchPage,
    });
    assert.equal(summary.tried, 2);
    assert.equal(summary.final, 1);
    assert.equal(summary.found, 1);
    assert.equal((await row("https://news.example/bad")).imageAttempts, MAX_ATTEMPTS);
    const [line] = logLines(debug.mock.calls, "feed image: unreadable");
    assert.ok(line, "the unreadable page is logged");
    assertHostOnly(line, "/bad", "parser broke");
  });

  test("logs carry the host only: no story URL, path or error message", async (t) => {
    const secretPath = "/story-token-abc123";
    const link = `https://news.example${secretPath}`;
    const message = `boom at ${link}`;
    await seed([link, `https://news.example${secretPath}-2`]);
    const debug = t.mock.method(app.log, "debug");
    const info = t.mock.method(app.log, "info");
    let calls = 0;
    await lookup(new Date(), {
      fetchPage: (async () => {
        calls += 1;
        if (calls === 1) throw new Error(message);
        return page(head(""), 404);
      }) satisfies FetchPage,
    });
    const logged = [...debug.mock.calls, ...info.mock.calls]
      .filter((call) => String(call.arguments[1]).startsWith("feed image:"))
      .map((call) => JSON.stringify(call.arguments));
    assert.ok(logged.length >= 3, "two outcome lines and the summary");
    for (const line of logged) {
      assert.ok(!line.includes(secretPath), line);
      assert.ok(!line.includes("boom"), line);
      assert.ok(line.includes("news.example") || line.includes("feeds.example"), line);
    }
  });

  test("a second sync while the lookup of that feed runs does not start another", async () => {
    const held = gate();
    let started = 0;
    const refresher = createFeedRefresher(app, {
      parse: parserOf(() => storiesOf(["https://news.example/again"])),
      lookupImages: async () => {
        started += 1;
        await held.opened;
      },
    });
    await refresher.syncOnce(FEED_URL);
    await waitFor(() => started === 1);
    await refresher.syncOnce(FEED_URL);
    await sleep(SETTLE_MS);
    assert.equal(started, 1);
    held.open();
    await refresher.idle();
    await refresher.syncOnce(FEED_URL);
    await waitFor(() => started === 2);
    await refresher.idle();
  });

  for (const value of ["-1", "101"]) {
    test(`FEED_IMAGE_LOOKUPS=${value} stops the start`, async () => {
      await assert.rejects(
        createTestAppWithEnv({ FEED_IMAGE_LOOKUPS: value }),
        /FEED_IMAGE_LOOKUPS/,
      );
    });
  }

  test("a legacy row is a target; an expired one in the same feed is not (AC 9)", async () => {
    const feed = await app.prisma.feed.create({ data: { url: FEED_URL, title: "Legacy" } });
    const old = new Date(Date.now() - 30 * 24 * 60 * MINUTE_MS);
    await app.prisma.$runCommandRaw({
      insert: "FeedItem",
      documents: [
        {
          feedId: { $oid: feed.id },
          link: "https://news.example/legacy",
          pubDate: { $date: new Date().toISOString() },
          createdAt: { $date: new Date().toISOString() },
        },
        {
          feedId: { $oid: feed.id },
          link: "https://news.example/expired",
          pubDate: { $date: old.toISOString() },
          createdAt: { $date: old.toISOString() },
        },
      ],
    });
    const seen: string[] = [];
    await lookup(new Date(), {
      fetchPage: (async (url) => {
        seen.push(url);
        return page(head(og(IMAGE)));
      }) satisfies FetchPage,
    });
    assert.deepEqual(seen, ["https://news.example/legacy"]);
    assert.equal((await row("https://news.example/legacy")).image, IMAGE);
  });

  describe("failure isolation and shutdown (AC 10)", () => {
    const failing: [string, () => Promise<unknown>][] = [
      ["rejects", async () => Promise.reject(new Error("lookup broke"))],
      [
        "throws synchronously",
        () => {
          throw new Error("lookup broke");
        },
      ],
    ];
    for (const [name, lookupImages] of failing) {
      test(`a lookup that ${name} does not fail the refresh`, async (t) => {
        const warn = t.mock.method(app.log, "warn");
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on("unhandledRejection", onUnhandled);
        try {
          const refresher = createFeedRefresher(app, {
            parse: parserOf(() => storiesOf(["https://news.example/iso"])),
            lookupImages,
          });
          const results = await refresher.refreshAll();
          await refresher.idle();
          await sleep(SETTLE_MS);
          assert.ok(results.length > 0);
          assert.ok(results.every((result) => result.ok));
          const lookupLogs = warn.mock.calls.filter((call) =>
            String(call.arguments[1]).startsWith("feed image:"),
          );
          assert.equal(lookupLogs.length, results.length);
          assert.deepEqual(unhandled, []);
        } finally {
          process.off("unhandledRejection", onUnhandled);
        }
      });
    }

    test("a failed sync starts no lookup", async () => {
      let started = 0;
      const refresher = createFeedRefresher(app, {
        parse: async () => {
          throw Object.assign(new Error("upstream 404"), { statusCode: 404 });
        },
        lookupImages: async () => {
          started += 1;
        },
      });
      await assert.rejects(refresher.syncOnce(FEED_URL));
      await refresher.idle();
      assert.equal(started, 0);
    });

    test("without lookupImages the refresher makes no page request", async () => {
      const link = pageLink("/p5");
      const refresher = createFeedRefresher(app, { parse: parserOf(() => storiesOf([link])) });
      await refresher.syncOnce(FEED_URL);
      await refresher.idle();
      assert.equal(hits.size, 0);
      assert.equal((await row(link)).imageAttempts, null);
    });

    test("close() while tasks are queued: the queued ones never fetch", async () => {
      await seed(Array.from({ length: 6 }, (_, n) => `https://news.example/q${n}`));
      const held = gate();
      let calls = 0;
      let closing = false;
      const fetchPage: FetchPage = async () => {
        calls += 1;
        await held.opened;
        return page(head(og(IMAGE)));
      };
      const run = lookupStoryImages(
        app,
        FEED_URL,
        context(new Date(), () => closing),
        {
          fetchPage,
        },
      );
      await waitFor(() => calls === LOOKUP_CONCURRENCY);
      closing = true;
      held.open();
      const summary = await run;
      assert.equal(calls, LOOKUP_CONCURRENCY);
      assert.equal(summary.tried, 0, "no write after close");
      assert.equal(await app.prisma.feedItem.count({ where: { image: IMAGE } }), 0);
    });

    test("shutdown during a hanging fetch ends in time, with no write after onClose", async (t) => {
      const own = await createTestApp();
      const errorLog = t.mock.method(own.log, "error");
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      let fetched = false;
      let summary: LookupSummary | undefined;
      const replaced: FeedRefresher = createFeedRefresher(own, {
        parse: parserOf(() => storiesOf(["https://news.example/hang"])),
        lookupImages: async (url, ctx) => {
          summary = await lookupStoryImages(own, url, ctx, {
            timeoutMs: SHORT_TIMEOUT_MS,
            // Hangs until its deadline, like a site that never answers
            fetchPage: async (_url, options) => {
              fetched = true;
              await sleep(options.timeoutMs ?? SHORT_TIMEOUT_MS);
              throw new UpstreamError("Upstream timed out");
            },
          });
        },
      });
      own.feedRefresher = replaced;
      try {
        await replaced.syncOnce(FEED_URL);
        await waitFor(() => fetched);
        const startedAt = Date.now();
        await closeTestApp(own);
        assert.ok(Date.now() - startedAt < SHUTDOWN_WAIT_MS + SHUTDOWN_SLACK_MS);
        // The fake fetch ends at its deadline; wait for the run itself, not a fixed time
        await waitFor(() => summary !== undefined);
        assert.equal(summary?.tried, 0, "the fetch ended after close: nothing written");
        assert.equal(errorLog.mock.callCount(), 0, "no error log on shutdown");
        assert.deepEqual(unhandled, []);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });
  });
});
