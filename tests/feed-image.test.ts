import { strict as assert } from "node:assert";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { appWith, FEED_URL, seedItem } from "./article-site.js";
import { closeTestApp, DAY_MS, stubQuery, throughRender } from "./setup.js";

/**
 * `GET /api/feed-images/:id`: a public redirect to the picture of a served story. The site's image
 * service follows it, so it has to trust one address only. The server never loads the picture.
 */
const PICTURE = "https://cdn.example/a.jpg";
const REMOVED_FEED_URL = "https://removed.example.test/rss";
const UNKNOWN_ID = "0123456789abcdef01234567";
const NOT_FOUND = { error: "Picture not found", statusCode: 404 };
const PICTURES_PER_MINUTE = 300;
const MINUTE_S = 60;
const VISITOR = "93.184.216.34";
const OTHER_VISITOR = "93.184.216.35";

type SeedOptions = Parameters<typeof seedItem>[2] & { image?: string | null };

let app: FastifyInstance;
let stories = 0;

const pathOf = (id: string) => `/api/feed-images/${id}`;
const get = (url: string, headers: Record<string, string> = {}) =>
  app.inject({ method: "GET", url, headers });
const getFrom = (visitor: string, url: string) =>
  app.inject({ method: "GET", url, ...throughRender(visitor) });

const setImage = (id: string, image: string | null) =>
  app.prisma.feedItem.update({ where: { id }, data: { image } });

/** A stored story; its picture is written as is, past the check the feed sync makes. */
async function story({ image = PICTURE, ...options }: SeedOptions = {}): Promise<string> {
  stories += 1;
  const id = await seedItem(app, `https://news.example/${stories}`, options);
  await setImage(id, image);
  return id;
}

/** The answer to an address sent exactly as written (`inject` drops `?` and `#x`). */
function rawGet(path: string): Promise<{ status: number; body: string; cache: string }> {
  const { port } = app.server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          body,
          cache: String(res.headers["cache-control"]),
        });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

async function assertNotFound(id: string, why: string): Promise<void> {
  const res = await get(pathOf(id));
  assert.equal(res.statusCode, 404, why);
  assert.deepEqual(res.json(), NOT_FOUND, why);
  assert.match(String(res.headers["cache-control"]), /no-store/, why);
  assert.equal(res.headers.location, undefined, why);
}

describe("picture of a served story", () => {
  before(async () => {
    app = await appWith();
    await app.listen({ host: "127.0.0.1", port: 0 });
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.feedItem.deleteMany();
    await app.prisma.feed.deleteMany();
  });

  test("a guest is sent to the same address the feed gives, for five minutes", async () => {
    for (const image of [PICTURE, "https://cdn.example/a b/é.png?w=1&h=2#top"]) {
      const id = await story({ image });
      const feed = await get(`/api/feed?url=${encodeURIComponent(FEED_URL)}`);
      const items = (feed.json() as { items: Array<{ id: string; image: string }> }).items;
      const listed = items.find((item) => item.id === id);
      assert.ok(listed?.image, "the feed lists the picture");

      // A broken session cookie changes nothing: the route is public
      for (const headers of [{}, { cookie: "token=broken" }]) {
        const res = await get(pathOf(id), headers);
        assert.equal(res.statusCode, 302, res.body);
        assert.equal(res.headers.location, listed.image);
        assert.equal(res.headers["cache-control"], "public, max-age=300");
        assert.equal(res.headers.pragma, undefined);
        assert.equal(res.headers.expires, undefined);
        assert.equal(res.headers["set-cookie"], undefined);
      }
    }
  });

  test("a story without a servable picture is one and the same 404, never stored", async () => {
    await assertNotFound(UNKNOWN_ID, "unknown id");
    await assertNotFound(await story({ image: null }), "no picture");
    await assertNotFound(await story({ image: "http://cdn.example/a.jpg" }), "plain http");
    await assertNotFound(await story({ image: "https://127.0.0.1/a.jpg" }), "private address");
    await assertNotFound(await story({ image: "/a.jpg" }), "relative address");
    const old = new Date(Date.now() - (app.config.FEEDS_MAX_AGE_DAYS + 1) * DAY_MS);
    await assertNotFound(await story({ pubDate: old }), "expired story");
    await assertNotFound(await story({ feedUrl: REMOVED_FEED_URL }), "story of a removed feed");
  });

  test("a picture found after the story is served at once", async () => {
    const id = await story({ image: null });
    await assertNotFound(id, "not found yet");
    await setImage(id, PICTURE);
    assert.equal((await get(pathOf(id))).statusCode, 302);
  });

  test("only the exact address is answered: one address per picture", async () => {
    const id = await story();
    const path = pathOf(id);
    assert.equal((await rawGet(path)).status, 302, "the exact address");
    const encoded = `%${id.charCodeAt(0).toString(16)}${id.slice(1)}`;
    const others = [
      `${path}?`,
      `${path}?x=1`,
      `${path}#x`,
      `${path};x`,
      pathOf(encoded),
      path.replace("feed-images", "feed%2Dimages"),
      path.replace("/api/", "/%61pi/"),
      pathOf(id.toUpperCase()),
      pathOf(id.slice(1)),
      pathOf(`${id}0`),
      pathOf(""),
    ];
    for (const other of others) {
      const res = await rawGet(other);
      assert.equal(res.status, 404, other);
      assert.deepEqual(JSON.parse(res.body), NOT_FOUND, other);
      assert.match(res.cache, /no-store/, other);
    }
  });

  test("a refused address does not reach the database", async () => {
    const id = await story();
    let reads = 0;
    const restore = stubQuery(app.prisma.feedItem, "findFirst", async () => {
      reads += 1;
      return null;
    });
    try {
      await rawGet(`${pathOf(id)}?x=1`);
      await rawGet(pathOf(id.toUpperCase()));
      assert.equal(reads, 0, "refused before any read");
      await rawGet(pathOf(id));
      assert.equal(reads, 1, "the exact address is one read");
    } finally {
      restore();
    }
  });

  test("a failed database read is a 500, not a missing picture", async () => {
    const id = await story();
    const restore = stubQuery(app.prisma.feedItem, "findFirst", async () => {
      throw new Error("database is down");
    });
    try {
      const res = await get(pathOf(id));
      assert.equal(res.statusCode, 500);
      assert.match(String(res.headers["cache-control"]), /no-store/);
      assert.ok(!res.body.includes("database is down"), "the cause stays in the log");
    } finally {
      restore();
    }
  });

  test("the server does not request the picture", async (t) => {
    const refuse = () => {
      throw new Error("no request may leave the server");
    };
    const secure = t.mock.method(https, "request", refuse);
    const plain = t.mock.method(http, "request", refuse);
    assert.equal((await get(pathOf(await story()))).statusCode, 302);
    assert.equal(secure.mock.callCount(), 0);
    assert.equal(plain.mock.callCount(), 0);
  });

  test("its own limit: 300 a minute per address, and the 429 is not stored", async () => {
    const id = await story();
    const feedLeft = async () => {
      const res = await getFrom(VISITOR, `/api/feed?url=${encodeURIComponent(FEED_URL)}`);
      assert.equal(res.statusCode, 200);
      return Number(res.headers["x-ratelimit-remaining"]);
    };
    const leftAtStart = await feedLeft();
    for (let i = 0; i < PICTURES_PER_MINUTE; i++) {
      assert.equal((await getFrom(VISITOR, pathOf(id))).statusCode, 302, `picture ${i}`);
    }
    const over = await getFrom(VISITOR, pathOf(id));
    const overEncoded = await getFrom(VISITOR, pathOf(id).replace("/api/", "/%61pi/"));
    for (const res of [over, overEncoded]) {
      assert.equal(res.statusCode, 429);
      const wait = Number(res.headers["retry-after"]);
      assert.ok(wait > 0 && wait <= MINUTE_S, `blocked for ${wait} s`);
      assert.match(String(res.headers["cache-control"]), /no-store/);
    }
    assert.equal((await getFrom(OTHER_VISITOR, pathOf(id))).statusCode, 302);
    assert.equal(await feedLeft(), leftAtStart - 1, "the feed's counter is untouched");
  });

  test("HEAD has no route, so it is no second counter", async () => {
    const res = await app.inject({ method: "HEAD", url: pathOf(await story()) });
    assert.equal(res.statusCode, 404);
  });
});
