import { strict as assert } from "node:assert";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { parseArticleByUrl } from "../src/modules/feed/articleService.js";
import {
  findServedItem,
  findServedItemByUrl,
  freshCutoff,
} from "../src/modules/feed/feedService.js";
import { closeTestApp, createTestAppWithEnv, DAY_MS } from "./setup.js";

const LOOPBACK = "127.0.0.1";
const FEED_URL = "https://feeds.example.test/rss";
const REMOVED_FEED_URL = "https://removed.example.test/rss";
const UNKNOWN_ID = "0123456789abcdef01234567";
// Every optional field of the parsed article is present, so the whole-article checks cover them all
const ARTICLE_HTML =
  '<html><head><title>Story title</title><link rel="canonical" href="https://news.example.test/story">' +
  '<meta name="description" content="Story summary"><meta name="author" content="Story author"></head>' +
  '<body><article><time datetime="2026-12-01T10:00:00Z">1 Dec</time><p>Story body text.</p></article></body></html>';
const ARTICLE_FIELDS = [
  "author",
  "canonicalUrl",
  "content",
  "description",
  "html",
  "publishedAt",
  "siteName",
  "title",
  "url",
];

/** A local "news site" that counts requests and records their paths. */
type Site = {
  origin: string;
  paths: string[];
  /** Holds every request until `release()` (for the in-flight cap). */
  hold(): void;
  release(): void;
  close(): Promise<void>;
};

async function startSite(
  handle: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(ARTICLE_HTML);
  },
): Promise<Site> {
  const paths: string[] = [];
  let held: (() => void)[] | null = null;
  const server = createServer((req, res) => {
    paths.push(req.url ?? "");
    if (held) held.push(() => handle(req, res));
    else handle(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://${LOOPBACK}:${port}`,
    paths,
    hold: () => {
      held = [];
    },
    release: () => {
      const waiting = held ?? [];
      held = null;
      for (const run of waiting) run();
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Waits until the site has seen `count` requests; fails instead of hanging. */
async function waitForRequests(site: Site, count: number, deadlineMs = 2000): Promise<void> {
  const end = Date.now() + deadlineMs;
  while (site.paths.length < count) {
    if (Date.now() > end) throw new Error(`the site saw ${site.paths.length} of ${count} requests`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function appWith(env: Record<string, string> = {}): Promise<FastifyInstance> {
  return createTestAppWithEnv({ FEEDS_SOURCES: FEED_URL, ...env });
}

/** Lets the article fetch reach the local site; `strict` puts the production policy back. */
function allowLocal(app: FastifyInstance) {
  app.articleFetchOptions.isAllowedAddress = (address) => address === LOOPBACK;
}
/** The documented 200 has no schema: the reply must be the parsed article, every field kept. */
async function assertWholeArticle(app: FastifyInstance, body: unknown, link: string) {
  const parsed = await parseArticleByUrl(app, link, app.articleFetchOptions);
  assert.deepEqual(Object.keys(parsed).sort(), ARTICLE_FIELDS, "the fixture fills every field");
  assert.deepEqual(body, JSON.parse(JSON.stringify(parsed)), "the whole parsed article");
}
function strict(app: FastifyInstance) {
  delete app.articleFetchOptions.isAllowedAddress;
}

async function seedItem(
  app: FastifyInstance,
  link: string,
  opts: { feedUrl?: string; pubDate?: Date | null; createdAt?: Date } = {},
): Promise<string> {
  const url = opts.feedUrl ?? FEED_URL;
  const feed = await app.prisma.feed.upsert({ where: { url }, update: {}, create: { url } });
  const item = await app.prisma.feedItem.create({
    data: {
      feedId: feed.id,
      link,
      title: "Story",
      pubDate: opts.pubDate === undefined ? new Date() : opts.pubDate,
      ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
    },
  });
  return item.id;
}

function expiredDate(app: FastifyInstance): Date {
  return new Date(Date.now() - (app.config.FEEDS_MAX_AGE_DAYS + 1) * DAY_MS);
}

async function signIn(app: FastifyInstance, email: string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, password: "password-123" },
  });
  return `token=${res.cookies.find((c) => c.name === "token")?.value ?? ""}`;
}

describe("GET /api/article/:id", () => {
  let app: FastifyInstance;
  let site: Site;

  before(async () => {
    app = await appWith();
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
    await site.close();
  });

  const read = (id: string) => app.inject({ method: "GET", url: `/api/article/${id}` });

  test("a guest reads a fresh feed item, fetched from its stored link", async () => {
    const id = await seedItem(app, `${site.origin}/story`);
    const res = await read(id);
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().title, "Story title");
    assert.deepEqual(site.paths, ["/story"]);
    await assertWholeArticle(app, res.json(), `${site.origin}/story`);
  });

  test("an unknown id → 404, and nothing is fetched", async () => {
    await seedItem(app, `${site.origin}/story`);
    const res = await read(UNKNOWN_ID);
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().error, "Not a feed article");
    assert.equal(site.paths.length, 0);
  });

  test("an expired dated item → 404, and nothing is fetched", async () => {
    const id = await seedItem(app, `${site.origin}/old`, { pubDate: expiredDate(app) });
    assert.equal((await read(id)).statusCode, 404);
    assert.equal(site.paths.length, 0);
  });

  test("an undated item stored before the cutoff → 404 (null and unset date)", async () => {
    const nullDate = await seedItem(app, `${site.origin}/a`, {
      pubDate: null,
      createdAt: expiredDate(app),
    });
    const unset = await seedItem(app, `${site.origin}/b`, { createdAt: expiredDate(app) });
    await app.prisma.$runCommandRaw({
      update: "FeedItem",
      updates: [{ q: { _id: { $oid: unset } }, u: { $unset: { pubDate: "" } } }],
    });
    assert.equal((await read(nullDate)).statusCode, 404);
    assert.equal((await read(unset)).statusCode, 404);
    assert.equal(site.paths.length, 0);
  });

  test("an undated item stored recently is served", async () => {
    const id = await seedItem(app, `${site.origin}/undated`, { pubDate: null });
    assert.equal((await read(id)).statusCode, 200);
  });

  test("an item of a feed that is no longer configured → 404", async () => {
    const id = await seedItem(app, `${site.origin}/gone`, { feedUrl: REMOVED_FEED_URL });
    assert.equal((await read(id)).statusCode, 404);
    assert.equal(site.paths.length, 0);
  });

  for (const bad of ["abc", "0123456789abcdef012345678", "0123456789ABCDEF01234567"]) {
    test(`a malformed id (${bad}) → 400`, async () => {
      assert.equal((await read(bad)).statusCode, 400);
    });
  }

  test("stored links in non-canonical forms are fetched as stored", async () => {
    const cases = [
      { link: site.origin, path: "/" },
      { link: `${site.origin.toUpperCase()}/Case`, path: "/Case" },
      {
        link: `${site.origin}/новини/статья`,
        path: "/%D0%BD%D0%BE%D0%B2%D0%B8%D0%BD%D0%B8/%D1%81%D1%82%D0%B0%D1%82%D1%8C%D1%8F",
      },
      { link: `${site.origin}/with space`, path: "/with%20space" },
    ];
    for (const { link, path } of cases) {
      const id = await seedItem(app, link);
      const res = await read(id);
      assert.equal(res.statusCode, 200, link);
      assert.equal(site.paths.at(-1), path, link);
    }
  });

  test("a stored link that is not a URL → 400", async () => {
    const id = await seedItem(app, "not a url");
    assert.equal((await read(id)).statusCode, 400);
  });

  test("the site failing → 502 without its error text", async () => {
    // `.invalid` never resolves (RFC 2606)
    const id = await seedItem(app, "https://no-such-site.invalid/story");
    const res = await read(id);
    assert.equal(res.statusCode, 502);
    assert.deepEqual(res.json(), { error: "Bad Gateway", statusCode: 502 });
  });

  // The parser's own cases are in article-parse.test.ts; here only the route's answer
  const refusedPages = {
    "not HTML (ABE-R45)": { type: "application/pdf", body: "%PDF-1.7 binary" },
    "nested too deeply (ABE-R44)": {
      type: "text/html",
      body: `<body>${"<div>".repeat(600)}</body>`,
    },
    "too many elements (ABE-R47)": {
      type: "text/html",
      body: `<body><p>${Array.from({ length: 300 }, (_, i) => `<b id=${i}>`).join("")}</p>${"<p>x</p>".repeat(3000)}</body>`,
    },
  };
  for (const [name, page] of Object.entries(refusedPages)) {
    test(`a page the parser refuses, ${name} → 502 without its reason`, async () => {
      await site.close();
      site = await startSite((_req, res) => {
        res.writeHead(200, { "content-type": page.type });
        res.end(page.body);
      });
      const res = await read(await seedItem(app, `${site.origin}/story`));
      assert.equal(res.statusCode, 502);
      assert.deepEqual(res.json(), { error: "Bad Gateway", statusCode: 502 });
    });
  }

  test("a stored link that redirects to a private address → 400", async () => {
    await site.close();
    site = await startSite((_req, res) => {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
    });
    const id = await seedItem(app, `${site.origin}/jump`);
    assert.equal((await read(id)).statusCode, 400);
    assert.deepEqual(site.paths, ["/jump"]);
  });

  test("HEAD does not start a fetch", async () => {
    const id = await seedItem(app, `${site.origin}/story`);
    const res = await app.inject({ method: "HEAD", url: `/api/article/${id}` });
    assert.equal(res.statusCode, 404);
    assert.equal(site.paths.length, 0);
  });
});

describe("GET /api/article/:id with the production address policy", () => {
  let app: FastifyInstance;

  before(async () => {
    app = await appWith();
  });
  after(async () => {
    await closeTestApp(app);
  });

  const unsafe = [
    "http://127.0.0.1:1/",
    "http://localhost:1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://[::1]:1/",
    "file:///etc/passwd",
    "ftp://example.com/file",
    "http://user:pw@example.com/",
  ];
  for (const link of unsafe) {
    test(`a stored ${link} → 400`, async () => {
      const id = await seedItem(app, link);
      const res = await app.inject({ method: "GET", url: `/api/article/${id}` });
      assert.equal(res.statusCode, 400);
    });
  }
});

describe("article route limits", () => {
  test("the per-client limit answers 429 and does not count other routes", async () => {
    const app = await appWith({ ARTICLE_RATE_LIMIT_MAX: "2" });
    try {
      await app.prisma.feed.create({ data: { url: FEED_URL, title: "Feed" } });
      const read = () => app.inject({ method: "GET", url: `/api/article/${UNKNOWN_ID}` });
      assert.equal((await read()).statusCode, 404);
      assert.equal((await read()).statusCode, 404);
      assert.equal((await read()).statusCode, 429);
      const feed = await app.inject({
        method: "GET",
        url: `/api/feed?url=${encodeURIComponent(FEED_URL)}`,
      });
      assert.equal(feed.statusCode, 200);
    } finally {
      await closeTestApp(app);
    }
  });

  test("over the server-wide cap of fetches at once → 503; the slot frees afterwards", async () => {
    const app = await appWith({ ARTICLE_MAX_IN_FLIGHT: "1" });
    const site = await startSite();
    try {
      allowLocal(app);
      const id = await seedItem(app, `${site.origin}/story`);
      site.hold();
      // Caught so a failed assertion below never leaves it unhandled
      const first = app
        .inject({ method: "GET", url: `/api/article/${id}` })
        .catch((e: unknown) => e);
      await waitForRequests(site, 1);
      const second = await app.inject({ method: "GET", url: `/api/article/${id}` });
      assert.equal(second.statusCode, 503);
      site.release();
      const firstRes = await first;
      assert.ok(!(firstRes instanceof Error), String(firstRes));
      assert.equal((firstRes as { statusCode: number }).statusCode, 200);
      const third = await app.inject({ method: "GET", url: `/api/article/${id}` });
      assert.equal(third.statusCode, 200);
    } finally {
      site.release();
      await site.close();
      await closeTestApp(app);
    }
  });
});

test("old route: over the server-wide cap of fetches at once → 503", async () => {
  const app = await appWith({ ARTICLE_MAX_IN_FLIGHT: "1" });
  const site = await startSite();
  try {
    allowLocal(app);
    const cookie = await signIn(app, "article-busy@example.com");
    await seedItem(app, `${site.origin}/story`);
    const url = `/api/article?url=${encodeURIComponent(`${site.origin}/story`)}`;
    site.hold();
    // Caught so a failed assertion below never leaves it unhandled
    const first = app.inject({ method: "GET", url, headers: { cookie } }).catch((e: unknown) => e);
    await waitForRequests(site, 1);
    const second = await app.inject({ method: "GET", url, headers: { cookie } });
    assert.equal(second.statusCode, 503);
    assert.deepEqual(Object.keys(second.json()).sort(), ["error", "statusCode"]);
    site.release();
    const firstRes = await first;
    assert.ok(!(firstRes instanceof Error), String(firstRes));
    assert.equal((firstRes as { statusCode: number }).statusCode, 200);
  } finally {
    site.release();
    await site.close();
    await closeTestApp(app);
  }
});

test("a failed fetch frees its slot (cap of 1: 400, 502, then 200)", async () => {
  const app = await appWith({ ARTICLE_MAX_IN_FLIGHT: "1" });
  const site = await startSite();
  try {
    allowLocal(app);
    const read = async (link: string) =>
      (await app.inject({ method: "GET", url: `/api/article/${await seedItem(app, link)}` }))
        .statusCode;
    assert.equal(await read("not a url"), 400);
    // A closed local port: refused at once, no DNS involved
    assert.equal(await read(`http://${LOOPBACK}:1/story`), 502);
    assert.equal(await read(`${site.origin}/story`), 200);
  } finally {
    strict(app);
    await site.close();
    await closeTestApp(app);
  }
});

test("the old route has the same per-client limit", async () => {
  const app = await appWith({ ARTICLE_RATE_LIMIT_MAX: "2" });
  try {
    const cookie = await signIn(app, "article-limit@example.com");
    const read = () =>
      app.inject({
        method: "GET",
        url: `/api/article?url=${encodeURIComponent("https://example.com/none")}`,
        headers: { cookie },
      });
    assert.equal((await read()).statusCode, 404);
    assert.equal((await read()).statusCode, 404);
    assert.equal((await read()).statusCode, 429);
  } finally {
    await closeTestApp(app);
  }
});

describe("GET /api/article?url= (signed in, kept until the site moves to ids)", () => {
  let app: FastifyInstance;
  let site: Site;
  let cookie: string;

  before(async () => {
    app = await appWith();
    cookie = await signIn(app, "article-reader@example.com");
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
    await site.close();
  });

  const read = (url: string, headers: Record<string, string> = { cookie }) =>
    app.inject({ method: "GET", url: `/api/article?url=${encodeURIComponent(url)}`, headers });

  test("a served link → 200 with the whole parsed article", async () => {
    await seedItem(app, `${site.origin}/story`);
    const res = await read(`${site.origin}/story`);
    assert.equal(res.statusCode, 200, res.body);
    await assertWholeArticle(app, res.json(), `${site.origin}/story`);
  });

  test("a guest → 401", async () => {
    await seedItem(app, `${site.origin}/story`);
    assert.equal((await read(`${site.origin}/story`, {})).statusCode, 401);
    assert.equal(site.paths.length, 0);
  });

  test("the site's normalised form of a stored link → 200, fetching the stored link", async () => {
    const cases = [
      { stored: site.origin, sent: `${site.origin}/`, path: "/" },
      {
        stored: `HTTP://${site.origin.slice("http://".length)}/Case`,
        sent: `${site.origin}/Case`,
        path: "/Case",
      },
      {
        stored: `${site.origin}/новини`,
        sent: new URL(`${site.origin}/новини`).href,
        path: "/%D0%BD%D0%BE%D0%B2%D0%B8%D0%BD%D0%B8",
      },
      { stored: `${site.origin}/raw`, sent: `${site.origin}/raw`, path: "/raw" },
    ];
    for (const { stored, sent, path } of cases) {
      await seedItem(app, stored);
      const res = await read(sent);
      assert.equal(res.statusCode, 200, stored);
      assert.equal(site.paths.at(-1), path, stored);
    }
  });

  test("a URL that is not a served link → 404, nothing fetched", async () => {
    await seedItem(app, `${site.origin}/story`);
    assert.equal((await read(`${site.origin}/other`)).statusCode, 404);
    assert.equal((await read("http://127.0.0.1:1/")).statusCode, 404);
    assert.equal(site.paths.length, 0);
  });

  test("an expired item's link → 404", async () => {
    await seedItem(app, `${site.origin}/old`, { pubDate: expiredDate(app) });
    assert.equal((await read(`${site.origin}/old`)).statusCode, 404);
    assert.equal(site.paths.length, 0);
  });

  test("a URL the schema accepts but `new URL` rejects → 404, not 500", async () => {
    await seedItem(app, `${site.origin}/story`);
    // A valid URI by the schema, but the port is over 65535
    const res = await read("http://example.com:99999/");
    assert.equal(res.statusCode, 404);
    assert.equal(site.paths.length, 0);
  });

  test("the site failing → 502 without its error text", async () => {
    // `.invalid` never resolves (RFC 2606)
    await seedItem(app, "https://no-such-site.invalid/story");
    const res = await read("https://no-such-site.invalid/story");
    assert.equal(res.statusCode, 502);
    assert.deepEqual(res.json(), { error: "Bad Gateway", statusCode: 502 });
  });

  test("a URL the schema refuses → 400; the lookup also returns null for it", async () => {
    assert.equal((await read("http://[::1/")).statusCode, 400);
    assert.equal(await findServedItemByUrl(app, new Set([FEED_URL]), "http://[::1/"), null);
  });

  test("HEAD does not start a fetch", async () => {
    await seedItem(app, `${site.origin}/story`);
    const res = await app.inject({
      method: "HEAD",
      url: `/api/article?url=${encodeURIComponent(`${site.origin}/story`)}`,
      headers: { cookie },
    });
    assert.equal(res.statusCode, 404);
    assert.equal(site.paths.length, 0);
  });
});

describe("served-item lookups", () => {
  let app: FastifyInstance;
  const allowed = new Set([FEED_URL]);

  before(async () => {
    app = await appWith();
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.feedItem.deleteMany();
    await app.prisma.feed.deleteMany();
  });

  test("an item dated exactly at the cutoff is served; a moment older is not", async () => {
    const now = new Date();
    const cutoff = freshCutoff(now, app.config.FEEDS_MAX_AGE_DAYS);
    const edge = await seedItem(app, "https://site.test/edge", { pubDate: cutoff });
    const older = await seedItem(app, "https://site.test/older", {
      pubDate: new Date(cutoff.getTime() - 1),
    });
    assert.deepEqual(await findServedItem(app, allowed, edge, now), {
      link: "https://site.test/edge",
    });
    assert.equal(await findServedItem(app, allowed, older, now), null);
  });

  test("a stored link that does not parse is skipped by the URL lookup", async () => {
    await seedItem(app, "not a url");
    await seedItem(app, "https://site.test/a");
    assert.deepEqual(await findServedItemByUrl(app, allowed, "https://site.test/a"), {
      link: "https://site.test/a",
    });
    assert.equal(await findServedItemByUrl(app, allowed, "not a url"), null);
  });
});
