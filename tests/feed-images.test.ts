import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { parseFeedXml } from "../src/modules/feed/feedParser.js";
import { type FeedParser, type ParsedFeed, syncFeed } from "../src/modules/feed/feedService.js";
import { STORY_IMAGE_MAX_LENGTH } from "../src/modules/feed/storyImage.js";
import { closeTestApp, createTestApp, HOUR_MS } from "./setup.js";

// Story images in the sync and in the /api/feed answer. No network: the parser is a fake, or
// real rss-parser on an XML string. The page lookup is covered by feed-image-lookup.test.ts.

const IMAGE = "https://cdn.example/a.jpg";
const LOOKED_UP = "https://cdn.example/from-page.jpg";

type AnswerItem = Record<string, unknown> & { link: string; image: string | null };

let app: FastifyInstance;
let feedUrl = "";

/** An hour ago: inside `FEEDS_MAX_AGE_DAYS`, so the item is stored and served. */
const recent = () => new Date(Date.now() - HOUR_MS).toUTCString();

const parserOf =
  (feed: ParsedFeed): FeedParser =>
  async () =>
    feed;

async function readAnswer(): Promise<AnswerItem[]> {
  const response = await app.inject({ method: "GET", url: "/api/feed" });
  assert.equal(response.statusCode, 200);
  return (response.json() as { items: AnswerItem[] }).items;
}

async function storedImage(link: string): Promise<string | null | undefined> {
  const row = await app.prisma.feedItem.findFirst({ where: { link } });
  return row?.image;
}

/** A synced feed with one item whose stored `image` is set by hand (bypassing the URL rule). */
async function storeWithImage(image: string): Promise<void> {
  const feed = await app.prisma.feed.create({ data: { url: feedUrl, title: "Stored" } });
  await app.prisma.feedItem.create({
    data: { feedId: feed.id, link: "https://example.com/stored", title: "Stored", image },
  });
}

const rss = (items: string) => `<?xml version="1.0"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
  <channel><title>Images</title>${items}</channel>
</rss>`;
const rssItem = (n: number, media: string) =>
  `<item><title>Story ${n}</title><link>https://news.example/${n}</link><pubDate>${recent()}</pubDate>${media}</item>`;

describe("story images: sync and answer", () => {
  before(async () => {
    app = await createTestApp();
    feedUrl = app.config.DEFAULT_FEED_URL ?? "";
    assert.ok(feedUrl);
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.feedItem.deleteMany();
    await app.prisma.feed.deleteMany();
  });

  test("every answer item has an image key (https or null) and no lookup fields (AC 1)", async () => {
    await syncFeed(
      app,
      feedUrl,
      parserOf({
        items: [
          {
            link: "https://news.example/1",
            title: "With",
            pubDate: recent(),
            enclosure: { url: IMAGE, type: "image/jpeg" },
          },
          { link: "https://news.example/2", title: "Without", pubDate: recent() },
        ],
      }),
    );
    const items = await readAnswer();
    assert.equal(items.length, 2);
    for (const item of items) {
      assert.ok("image" in item, item.link);
      assert.ok(item.image === null || item.image.startsWith("https://"), item.link);
      assert.equal("imageCheckedAt" in item, false);
      assert.equal("imageAttempts" in item, false);
    }
    const byLink = new Map(items.map((item) => [item.link, item.image]));
    assert.equal(byLink.get("https://news.example/1"), IMAGE);
    assert.equal(byLink.get("https://news.example/2"), null);
  });

  test("a synced feed with no items answers an empty list (AC 1, empty case)", async () => {
    await syncFeed(app, feedUrl, parserOf({ title: "Empty", items: [] }));
    assert.deepEqual(await readAnswer(), []);
  });

  test("RSS XML: media fields go through rss-parser customFields (AC 2, rows 1–4, 18–20)", async () => {
    const xml = rss(
      [
        rssItem(1, `<media:content url="${IMAGE}"/>`),
        rssItem(
          2,
          '<media:content url="https://cdn.example/v.mp4" medium="video"/><media:thumbnail url="https://cdn.example/t.jpg"/>',
        ),
        rssItem(3, '<enclosure url="https://cdn.example/a.mp3" type="audio/mpeg" length="1"/>'),
        rssItem(4, "<media:content/>"),
        rssItem(18, `<media:content url="${IMAGE}" type="video/mp4"/>`),
        rssItem(
          19,
          '<media:content url="https://cdn.example/v.mp4" medium="video"/><media:content url="https://cdn.example/e.jpg" medium="image"/>',
        ),
        rssItem(20, '<media:content url="/img/r.jpg"/>'),
      ].join(""),
    );
    const parsed = await parseFeedXml(xml);
    await syncFeed(app, "https://feeds.example/rss", async () => parsed);
    const expected: Record<string, string | null> = {
      "https://news.example/1": IMAGE,
      "https://news.example/2": "https://cdn.example/t.jpg",
      "https://news.example/3": null,
      "https://news.example/4": null,
      "https://news.example/18": null,
      "https://news.example/19": "https://cdn.example/e.jpg",
      "https://news.example/20": "https://feeds.example/img/r.jpg",
    };
    for (const [link, image] of Object.entries(expected)) {
      assert.equal(await storedImage(link), image, link);
    }
  });

  test("bad media shapes give no image and the row is still stored (AC 2, error case)", async () => {
    await syncFeed(
      app,
      feedUrl,
      parserOf({
        items: [
          { link: "https://news.example/a", pubDate: recent(), mediaContent: [{}] },
          { link: "https://news.example/b", pubDate: recent(), mediaContent: [] },
          {
            link: "https://news.example/c",
            pubDate: recent(),
            enclosure: { url: IMAGE, type: "audio/mpeg" },
          },
        ],
      }),
    );
    assert.equal(await app.prisma.feedItem.count(), 3);
    for (const item of await readAnswer()) assert.equal(item.image, null, item.link);
  });

  test("a re-sync without a valid RSS image keeps the stored image (AC 8)", async () => {
    const link = "https://news.example/kept";
    await syncFeed(app, feedUrl, parserOf({ items: [{ link, pubDate: recent() }] }));
    // As the image lookup would write it
    await app.prisma.feedItem.updateMany({ where: { link }, data: { image: LOOKED_UP } });

    await syncFeed(
      app,
      feedUrl,
      parserOf({ items: [{ link, title: "Again", pubDate: recent() }] }),
    );
    assert.equal(await storedImage(link), LOOKED_UP);

    const invalid = { mediaContent: [{ $: { url: "http://cdn.example/plain.jpg" } }] };
    await syncFeed(app, feedUrl, parserOf({ items: [{ link, pubDate: recent(), ...invalid }] }));
    assert.equal(await storedImage(link), LOOKED_UP);
  });

  test("an RSS image that appears later replaces the stored one (AC 8)", async () => {
    const link = "https://news.example/gains";
    await syncFeed(app, feedUrl, parserOf({ items: [{ link, pubDate: recent() }] }));
    await app.prisma.feedItem.updateMany({ where: { link }, data: { image: LOOKED_UP } });
    const media = { mediaContent: [{ $: { url: IMAGE } }] };
    await syncFeed(app, feedUrl, parserOf({ items: [{ link, pubDate: recent(), ...media }] }));
    assert.equal(await storedImage(link), IMAGE);
  });

  test("a legacy row without the image fields is served with image null (AC 9)", async () => {
    const feed = await app.prisma.feed.create({ data: { url: feedUrl, title: "Legacy" } });
    await app.prisma.$runCommandRaw({
      insert: "FeedItem",
      documents: [
        {
          feedId: { $oid: feed.id },
          link: "https://news.example/legacy",
          title: "Legacy",
          createdAt: { $date: new Date().toISOString() },
        },
      ],
    });
    const items = await readAnswer();
    assert.equal(items.length, 1);
    assert.equal(items[0]?.image, null);
  });

  const unsafeStored: [string, string][] = [
    ["javascript:", "javascript:alert(1)"],
    ["2,049 characters", `https://cdn.example/${"a".repeat(STORY_IMAGE_MAX_LENGTH + 1 - 20)}`],
    [
      "a short unicode value over the limit once serialized",
      `https://cdn.example/${"ф".repeat(400)}`,
    ],
    ["a relative value", "/img/x.jpg"],
    ["http", "http://cdn.example/a.jpg"],
  ];
  for (const [name, image] of unsafeStored) {
    test(`a stored ${name} image is served as null (AC 12)`, async () => {
      await storeWithImage(image);
      const [item] = await readAnswer();
      assert.equal(item?.image, null);
    });
  }

  test("the answer carries the serialized href (AC 12)", async () => {
    await storeWithImage("https://CDN.example/a.jpg");
    const [item] = await readAnswer();
    assert.equal(item?.image, IMAGE);
  });
});
