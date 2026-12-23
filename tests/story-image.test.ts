import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { MAX_HTML_DEPTH } from "../src/modules/feed/htmlLimits.js";
import {
  metaImageOf,
  STORY_IMAGE_MAX_INPUT_LENGTH,
  STORY_IMAGE_MAX_LENGTH,
  storyImageOf,
  toStoryImageUrl,
} from "../src/modules/feed/storyImage.js";

const FEED_URL = "https://feeds.example/rss";
const PAGE_URL = "https://m.news.example/x";
const IMAGE = "https://cdn.example/a.jpg";
/** Linear work on these inputs takes a few ms; the quadratic regex took ~100 ms at 8k dots. */
const LINEAR_BOUND_MS = 50;
/** Far over the input cap: `/\.+$/` on a hostname this long took about a minute. */
const HUGE_DOT_RUN = 200_000;

/**
 * A relative value of exactly `length` characters that resolves to a short href: the `./`
 * segments vanish on resolution, so the raw length and the href length differ.
 */
const relativeOfLength = (length: number) => {
  const name = "a.png";
  const pad = length - name.length;
  return `${"./".repeat(Math.floor(pad / 2))}${pad % 2 === 1 ? "x" : ""}${name}`;
};

const media = (attributes: Record<string, string>) => ({ $: attributes });
const head = (...tags: string[]) => `<html><head>${tags.join("")}</head><body></body></html>`;
const meta = (attribute: "property" | "name", key: string, content: string) =>
  `<meta ${attribute}="${key}" content="${content}">`;

/** An https URL of exactly `length` characters. */
const urlOfLength = (length: number) => {
  const prefix = "https://cdn.example/";
  return `${prefix}${"a".repeat(length - prefix.length)}`;
};

describe("toStoryImageUrl", () => {
  test("keeps an absolute https URL as its serialized href", () => {
    assert.equal(toStoryImageUrl(IMAGE), IMAGE);
    assert.equal(toStoryImageUrl("  https://CDN.example/a.jpg  "), IMAGE);
  });

  test("resolves a relative value against the base (row 5)", () => {
    assert.equal(toStoryImageUrl("/img/b.png", PAGE_URL), "https://m.news.example/img/b.png");
  });

  test("refuses a relative value without a base (the answer mapper)", () => {
    assert.equal(toStoryImageUrl("/img/x.jpg"), null);
  });

  const refused: [string, unknown][] = [
    ["http (row 6, not upgraded)", "http://news.example/c.jpg"],
    ["credentials (row 7)", "https://u:p@cdn.example/d.jpg"],
    ["username only", "https://u@cdn.example/d.jpg"],
    ["javascript: (row 8)", "javascript:alert(1)"],
    ["data: (row 8)", "data:image/png;base64,AAAA"],
    ["empty", "   "],
    ["not a string", 42],
    ["undefined", undefined],
    ["not a URL", "https://"],
    ["a loopback IP", "https://127.0.0.1/x.png"],
    ["a private IP", "https://10.0.0.5/x.png"],
    ["the metadata IP", "https://169.254.169.254/x.png"],
    ["an IPv6 loopback", "https://[::1]/x.png"],
    ["localhost", "https://localhost/x.png"],
    ["a localhost subdomain", "https://cdn.LOCALHOST/x.png"],
    ["localhost with a trailing dot", "https://localhost./x.png"],
    ["localhost with two trailing dots", "https://localhost../x.png"],
    ["an IPv4 in hex short form", "https://0x7f.1/x.png"],
    ["an IPv4-mapped private IPv6", "https://[::ffff:10.0.0.1]/x.png"],
  ];
  for (const [name, raw] of refused) {
    test(`refuses ${name}`, () => assert.equal(toStoryImageUrl(raw, PAGE_URL), null));
  }

  test("a huge raw value is refused before parsing, in linear time", () => {
    // Guards the early length return; the next test is the one that catches a quadratic regex
    const raw = `https://${".".repeat(HUGE_DOT_RUN)}x/a.png`;
    const startedAt = performance.now();
    assert.equal(toStoryImageUrl(raw), null);
    assert.ok(performance.now() - startedAt < LINEAR_BOUND_MS);
  });

  test("a long run of dots under the input cap is still refused quickly", () => {
    const raw = `https://${".".repeat(STORY_IMAGE_MAX_INPUT_LENGTH - 20)}x/a.png`;
    // Warm the URL parser first: only the hostname work is timed
    assert.equal(toStoryImageUrl(IMAGE), IMAGE);
    const startedAt = performance.now();
    assert.equal(toStoryImageUrl(raw), null);
    assert.ok(performance.now() - startedAt < LINEAR_BOUND_MS);
  });

  test("input cap boundary: exactly the cap is kept, one more is refused", () => {
    const atCap = relativeOfLength(STORY_IMAGE_MAX_INPUT_LENGTH);
    assert.equal(atCap.length, STORY_IMAGE_MAX_INPUT_LENGTH);
    // The cap leaves an odd pad, so the name carries the `x`
    assert.equal(toStoryImageUrl(atCap, PAGE_URL), "https://m.news.example/xa.png");
    const overCap = relativeOfLength(STORY_IMAGE_MAX_INPUT_LENGTH + 1);
    assert.equal(overCap.length, STORY_IMAGE_MAX_INPUT_LENGTH + 1);
    assert.equal(toStoryImageUrl(overCap, PAGE_URL), null);
  });

  test("the input cap counts the value after trim", () => {
    const padded = `  ${relativeOfLength(STORY_IMAGE_MAX_INPUT_LENGTH)}  `;
    assert.equal(toStoryImageUrl(padded, PAGE_URL), "https://m.news.example/xa.png");
  });

  test("a public IP literal is kept", () => {
    assert.equal(toStoryImageUrl("https://93.184.216.34/x.png"), "https://93.184.216.34/x.png");
  });

  test("length boundary: 2048 kept, 2049 refused (row 9)", () => {
    assert.equal(toStoryImageUrl(urlOfLength(STORY_IMAGE_MAX_LENGTH)), urlOfLength(2048));
    assert.equal(toStoryImageUrl(urlOfLength(STORY_IMAGE_MAX_LENGTH + 1)), null);
  });

  test("the length is checked on the serialized href, not the raw string", () => {
    // Each "ф" is 1 character raw but 6 once percent-encoded (%D1%84)
    const raw = `https://cdn.example/${"ф".repeat(400)}`;
    assert.ok(raw.length < STORY_IMAGE_MAX_LENGTH);
    assert.equal(toStoryImageUrl(raw), null);
  });

  test("a unicode path is stored percent-encoded (row 16)", () => {
    assert.equal(
      toStoryImageUrl("https://cdn.example/фото.jpg"),
      "https://cdn.example/%D1%84%D0%BE%D1%82%D0%BE.jpg",
    );
  });
});

describe("storyImageOf (RSS)", () => {
  test("media:content without medium or type is an image (row 1)", () => {
    assert.equal(storyImageOf({ mediaContent: [media({ url: IMAGE })] }, FEED_URL), IMAGE);
  });

  test("video media:content is skipped for the thumbnail (row 2)", () => {
    const item = {
      mediaContent: [media({ url: "https://cdn.example/v.mp4", medium: "video" })],
      mediaThumbnail: [media({ url: "https://cdn.example/t.jpg" })],
    };
    assert.equal(storyImageOf(item, FEED_URL), "https://cdn.example/t.jpg");
  });

  test("an audio enclosure gives no image (row 3)", () => {
    const item = { enclosure: { url: "https://cdn.example/a.mp3", type: "audio/mpeg" } };
    assert.equal(storyImageOf(item, FEED_URL), null);
  });

  test("an image enclosure is used last", () => {
    const item = { enclosure: { url: IMAGE, type: "image/jpeg" } };
    assert.equal(storyImageOf(item, FEED_URL), IMAGE);
  });

  test("media:content without $, an empty array, or junk gives no image (row 4)", () => {
    assert.equal(storyImageOf({ mediaContent: [{}] }, FEED_URL), null);
    assert.equal(storyImageOf({ mediaContent: [] }, FEED_URL), null);
    assert.equal(storyImageOf({ mediaContent: "text", mediaThumbnail: [null] }, FEED_URL), null);
    assert.equal(storyImageOf({}, FEED_URL), null);
  });

  test("type video/mp4 without medium is not an image (row 18)", () => {
    const item = { mediaContent: [media({ url: IMAGE, type: "video/mp4" })] };
    assert.equal(storyImageOf(item, FEED_URL), null);
  });

  test("document order: the image after a video wins (row 19)", () => {
    const item = {
      mediaContent: [
        media({ url: "https://cdn.example/v.mp4", medium: "video" }),
        media({ url: "https://cdn.example/e.jpg", medium: "image" }),
      ],
    };
    assert.equal(storyImageOf(item, FEED_URL), "https://cdn.example/e.jpg");
  });

  test("medium wins over type", () => {
    const item = { mediaContent: [media({ url: IMAGE, medium: "image", type: "video/mp4" })] };
    assert.equal(storyImageOf(item, FEED_URL), IMAGE);
  });

  test("a relative URL resolves against the feed URL (row 20)", () => {
    const item = { mediaContent: [media({ url: "/img/r.jpg" })] };
    assert.equal(storyImageOf(item, FEED_URL), "https://feeds.example/img/r.jpg");
  });

  test("the first candidate that passes the URL rule wins", () => {
    const item = {
      mediaContent: [media({ url: "http://cdn.example/plain.jpg" })],
      mediaThumbnail: [media({ url: "https://cdn.example/t.jpg" })],
    };
    assert.equal(storyImageOf(item, FEED_URL), "https://cdn.example/t.jpg");
  });
});

describe("metaImageOf (page head)", () => {
  // `<html>` = 1, `<head>` = 2: a `<template>` in the head adds one level, its content the rest
  const deepHead = (depth: number) =>
    `<html><head>${meta("property", "og:image", IMAGE)}<template>${"<div>".repeat(depth - 3)}</template></head></html>`;

  test(`a head ${MAX_HTML_DEPTH} deep still gives its picture; one level deeper gives none`, () => {
    assert.equal(metaImageOf(deepHead(MAX_HTML_DEPTH), PAGE_URL), IMAGE);
    assert.equal(metaImageOf(deepHead(MAX_HTML_DEPTH + 1), PAGE_URL), null);
  });

  test("a head that re-creates formatting elements past the element cap gives none (ABE-R47)", () => {
    const formatting = Array.from({ length: 300 }, (_, i) => `<b id=${i}>`).join("");
    const html = `<html><head>${meta("property", "og:image", IMAGE)}</head><p>${formatting}</p>${"<p>x</p>".repeat(3000)}`;
    assert.equal(metaImageOf(html, PAGE_URL), null);
  });

  test("og:image relative to the final URL (row 5)", () => {
    const html = head(meta("property", "og:image", "/img/b.png"));
    assert.equal(metaImageOf(html, PAGE_URL), "https://m.news.example/img/b.png");
  });

  test("the first valid key wins: http og:image, https twitter:image (row 6)", () => {
    const html = head(
      meta("property", "og:image", "http://news.example/c.jpg"),
      meta("name", "twitter:image", "https://cdn.example/c.jpg"),
    );
    assert.equal(metaImageOf(html, PAGE_URL), "https://cdn.example/c.jpg");
  });

  test("key order beats document order", () => {
    const html = head(
      meta("name", "twitter:image", "https://cdn.example/tw.jpg"),
      meta("property", "og:image:secure_url", "https://cdn.example/secure.jpg"),
      meta("property", "og:image", "https://cdn.example/og.jpg"),
    );
    assert.equal(metaImageOf(html, PAGE_URL), "https://cdn.example/og.jpg");
  });

  test("a repeated og:image: the first invalid, the second valid", () => {
    const html = head(
      meta("property", "og:image", "javascript:alert(1)"),
      meta("property", "og:image", "https://cdn.example/second.jpg"),
    );
    assert.equal(metaImageOf(html, PAGE_URL), "https://cdn.example/second.jpg");
  });

  test('name="og:image" is accepted (D5) and keys match in any case', () => {
    assert.equal(metaImageOf(head(meta("name", "og:image", IMAGE)), PAGE_URL), IMAGE);
    assert.equal(metaImageOf(head(meta("property", "OG:Image", IMAGE)), PAGE_URL), IMAGE);
  });

  test("property and name on one tag: either can carry the key", () => {
    const html = head(`<meta property="og:site_name" name="twitter:image" content="${IMAGE}">`);
    assert.equal(metaImageOf(html, PAGE_URL), IMAGE);
  });

  test("values are trimmed; an empty content is no tag", () => {
    const html = head(
      meta("property", "og:image", "   "),
      meta("property", "og:image:secure_url", `  ${IMAGE}  `),
    );
    assert.equal(metaImageOf(html, PAGE_URL), IMAGE);
  });

  test("&amp; in the query is decoded once (row 14)", () => {
    const html = head(meta("property", "og:image", "https://cdn.example/i.jpg?a=1&amp;b=2"));
    assert.equal(metaImageOf(html, PAGE_URL), "https://cdn.example/i.jpg?a=1&b=2");
  });

  test("only invalid values, or no tags at all, give null (rows 7, 8, 10)", () => {
    const html = head(
      meta("property", "og:image", "https://u:p@cdn.example/d.jpg"),
      meta("name", "twitter:image", "data:image/png;base64,AAAA"),
    );
    assert.equal(metaImageOf(html, PAGE_URL), null);
    assert.equal(metaImageOf(head("<title>t</title>"), PAGE_URL), null);
    assert.equal(metaImageOf("", PAGE_URL), null);
  });

  test("<base href> is ignored", () => {
    const html = head(
      '<base href="https://other.example/">',
      meta("property", "og:image", "/i.jpg"),
    );
    assert.equal(metaImageOf(html, PAGE_URL), "https://m.news.example/i.jpg");
  });

  test('a head cut inside content="..." gives no tag', () => {
    const html = `<html><head>${meta("property", "og:image", IMAGE).slice(0, 40)}`;
    assert.equal(metaImageOf(html, PAGE_URL), null);
  });

  test("a cut head still yields the tags before the cut (row 13 shape)", () => {
    const html = `<html><head>${meta("property", "og:image", IMAGE)}<script>${"x".repeat(100)}`;
    assert.equal(metaImageOf(html, PAGE_URL), IMAGE);
  });
});
