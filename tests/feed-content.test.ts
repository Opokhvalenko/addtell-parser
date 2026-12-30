import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { parseFeedXml } from "../src/modules/feed/feedParser.js";
import { toItemData } from "../src/modules/feed/feedService.js";

const LINK = "https://news.example/story";
const NO_CUTOFF = new Date(0);
const KEEP = 100;

/** The stored content of one item. */
function stored(content: string): string | null | undefined {
  return toItemData({ items: [{ link: LINK, content }] }, KEEP, NO_CUTOFF)[0]?.content;
}

/** The most expensive item found that the limits accept: every `<br>` splits the text. */
const HEAVY_ITEM = "a<br>".repeat(490);

function heavyItems(count: number) {
  return Array.from({ length: count }, (_, n) => ({ link: `${LINK}/${n}`, content: HEAVY_ITEM }));
}

/** User CPU milliseconds: unlike wall time, not stretched by other programs. */
function cpuMs(run: () => void): number {
  const start = process.cpuUsage();
  run();
  return process.cpuUsage(start).user / 1000;
}

describe("a value with half a character counts as missing", () => {
  const first = (item: Record<string, unknown>) =>
    toItemData({ items: [{ link: LINK, ...item }] }, KEEP, NO_CUTOFF)[0];

  for (const [name, half] of [
    ["first half", "a\uD83Db"],
    ["second half", "a\uDE00b"],
    ["halves in the wrong order", "a\uDE00\uD83Db"],
    ["a whole one next to a half", "\u{1F600}\uD83D"],
  ] as const) {
    test(`${name}: the story stays without its title, guid and text`, () => {
      const stored = first({ title: half, guid: half, content: half });
      assert.equal(stored?.link, LINK);
      assert.deepEqual([stored.title, stored.guid, stored.content], [null, null, null]);
    });
  }

  test("a damaged content:encoded gives way to content", () => {
    const item = { "content:encoded": "long \uD83D", content: "short" };
    assert.equal(first(item)?.content, "<p>short</p>");
  });

  test("whole emoji stay in the title, guid and text", () => {
    const text = "\u{1F600} news \u{1F468}\u200D\u{1F469}";
    const stored = first({ title: text, guid: text, content: text });
    assert.deepEqual(
      [stored?.title, stored?.guid, stored?.content],
      [text, text, `<p>${text}</p>`],
    );
  });
});

describe("links of stored feed items", () => {
  for (const link of [
    "javascript:alert(1)",
    " JavaScript:alert(1)",
    "java\nscript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "ftp://news.example/story",
    "/story",
    "not an address",
    "https://",
    "https://news.example/a\uD800b",
    "https://news.example/a\uDC00b",
  ]) {
    test(`${JSON.stringify(link)} is not stored`, () => {
      const kept = toItemData({ items: [{ link }, { link: LINK }] }, KEEP, NO_CUTOFF);
      assert.deepEqual(
        kept.map((i) => i.link),
        [LINK],
      );
    });
  }

  for (const link of [
    "http://news.example/story",
    "HTTPS://News.example/story?a=1#b",
    "https://news.example/\u{1F600}",
  ]) {
    test(`${link} is stored as it is`, () => {
      const kept = toItemData({ items: [{ link }] }, KEEP, NO_CUTOFF);
      assert.deepEqual(
        kept.map((i) => i.link),
        [link],
      );
    });
  }

  test("a link of 2048 characters is stored, one longer is not", () => {
    const atLimit = `${LINK}?${"a".repeat(2047 - LINK.length)}`;
    const kept = toItemData(
      { items: [{ link: atLimit }, { link: `${atLimit}a` }] },
      KEEP,
      NO_CUTOFF,
    );
    assert.deepEqual(
      kept.map((i) => i.link),
      [atLimit],
    );
  });

  // URL turns such a host into ASCII in quadratic time: 20 000 characters took 0.7 s of CPU
  test("very long hosts cost little", () => {
    const host = Array.from({ length: 20_000 }, (_, n) => String.fromCharCode(0x4e00 + n)).join("");
    const items = Array.from({ length: 10 }, (_, n) => ({ link: `https://${host}/${n}` }));
    const ms = cpuMs(() => toItemData({ items }, KEEP, NO_CUTOFF));
    assert.ok(ms < 1500, `${Math.round(ms)} ms of CPU for ${items.length} links`);
  });

  test("refused links take no place among the kept items", () => {
    const pubDate = "Wed, 30 Dec 2026 10:00:00 GMT";
    const kept = toItemData(
      { items: [{ link: "javascript:alert(1)", pubDate }, { link: LINK }] },
      1,
      NO_CUTOFF,
    );
    assert.deepEqual(
      kept.map((i) => i.link),
      [LINK],
    );
  });
});

describe("content of stored feed items", () => {
  for (const [name, html, expected] of [
    ["plain text", "Hello", "<p>Hello</p>"],
    ["a script goes with its text", "<p>ok</p><script>alert(1)</script>", "<p>ok</p>"],
    ["a style goes with its text", "ok<style>p{color:red}</style>", "<p>ok</p>"],
    ["noscript goes with its text", "ok<noscript><img src=x></noscript>", "<p>ok</p>"],
    ["a template goes with its text", "ok<template><b>x</b></template>", "<p>ok</p>"],
    ["an event handler", '<img src="x" onerror="alert(1)">text', "<p>text</p>"],
    ["a link leaves its text", '<a href="https://other.example">read</a> on', "<p>read on</p>"],
    ["escaped markup stays text", "a &lt;b&gt; &amp; c", "<p>a &lt;b&gt; &amp; c</p>"],
    [
      "an escaped script stays text",
      "&lt;script&gt;alert(1)&lt;/script&gt;",
      "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>",
    ],
    [
      "markup inside a raw text element stays text",
      "<xmp><img src=x></xmp>",
      "<p>&lt;img src=x&gt;</p>",
    ],
    [
      "lines",
      "<div>one</div>two<br>three<ul><li>four</li></ul>",
      "<p>one</p><p>two</p><p>three</p><p>four</p>",
    ],
    [
      "a line break in the source is a space",
      "<p>one\r\ntwo</p>\nthree",
      "<p>one two</p><p>three</p>",
    ],
    ["paragraphs", "<p>a</p><p>b</p>", "<p>a</p><p>b</p>"],
    ["a frame goes with its fallback", 'ok<iframe src="x"><p>No frames</p></iframe>', "<p>ok</p>"],
    [
      "headings, quotes and cells do not glue words",
      "<h2>News</h2>a<blockquote>b</blockquote>c<table><tr><td>d</td><td>e</td></tr></table>",
      "<p>News</p><p>a</p><p>b</p><p>c</p><p>d</p><p>e</p>",
    ],
    ["noembed goes with its text", "ok<noembed><b>x</b></noembed>", "<p>ok</p>"],
    ["noframes goes with its text", "ok<noframes><b>x</b></noframes>", "<p>ok</p>"],
    [
      "a table title ends its line",
      "<table><caption>Total</caption></table>after",
      "<p>Total</p><p>after</p>",
    ],
    ["a rule parts two lines", "one<hr>two", "<p>one</p><p>two</p>"],
    ["spaces", "<p>  a \u00a0 b\t</p><p> </p>", "<p>a b</p>"],
    ["unicode", "<p>Привіт 👋🏽</p>", "<p>Привіт 👋🏽</p>"],
  ] as const) {
    test(name, () => assert.equal(stored(html), expected));
  }

  const BLOCKS =
    "p div blockquote pre h1 h2 h3 h4 h5 h6 ul ol li dl dt dd section article aside header footer figure figcaption address details summary main nav form fieldset legend center";
  for (const tag of BLOCKS.split(" ")) {
    test(`<${tag}> starts and ends a line`, () =>
      assert.equal(stored(`a<${tag}>b</${tag}>c`), "<p>a</p><p>b</p><p>c</p>"));
  }

  test("a Hacker News item keeps its four lines", () => {
    const html = [
      '<p>Article URL: <a href="https://a.example/x">https://a.example/x</a></p>',
      '<p>Comments URL: <a href="https://news.ycombinator.com/item?id=1">https://news.ycombinator.com/item?id=1</a></p>',
      "<p>Points: 42</p>",
      "<p># Comments: 7</p>",
    ].join("\n");
    assert.equal(
      stored(html),
      "<p>Article URL: https://a.example/x</p>" +
        "<p>Comments URL: https://news.ycombinator.com/item?id=1</p>" +
        "<p>Points: 42</p><p># Comments: 7</p>",
    );
  });

  for (const html of ["", "   ", "<img src=x>", "<script>alert(1)</script>"]) {
    test(`${JSON.stringify(html)} has no text: null`, () => assert.equal(stored(html), null));
  }

  test("content:encoded comes before content", () => {
    const item = { link: LINK, content: "short", "content:encoded": "<p>full</p>" };
    assert.equal(toItemData({ items: [item] }, KEEP, NO_CUTOFF)[0]?.content, "<p>full</p>");
  });

  // rss-parser hands over an object for an empty element with an attribute
  test("a content:encoded that is not text counts as missing", async () => {
    const contentOf = async (description: string) => {
      const xml = `<rss version="2.0"><channel><title>t</title>
        <item><link>${LINK}</link>${description}<content:encoded a="b"/></item></channel></rss>`;
      return toItemData(await parseFeedXml(xml), KEEP, NO_CUTOFF).map((item) => item.content);
    };
    assert.deepEqual(await contentOf(""), [null]);
    assert.deepEqual(await contentOf("<description>short</description>"), ["<p>short</p>"]);
  });
});

describe("the limits of a feed item", () => {
  test("the heavy item of the cost tests is one the limits accept", () => {
    assert.equal(stored(HEAVY_ITEM), "<p>a</p>".repeat(490));
  });

  // The parser adds <html>, <head> and <body>: 3 elements and 2 levels
  for (const [name, atLimit, over] of [
    ["20 000 characters", "a".repeat(20_000), "a".repeat(20_001)],
    ["500 elements", `x${"<b></b>".repeat(497)}`, `x${"<b></b>".repeat(498)}`],
    ["1 000 nodes", `x${"<!---->".repeat(996)}`, `x${"<!---->".repeat(997)}`],
    [
      "500 attributes",
      `${"<b a b c d e>x</b>".repeat(100)}`,
      `${"<b a b c d e>x</b>".repeat(100)}<b a>`,
    ],
    ["64 levels", `${"<div>".repeat(62)}x`, `${"<div>".repeat(63)}x`],
  ] as const) {
    test(`${name}: kept at the limit, no content over it`, () => {
      assert.ok(stored(atLimit), "at the limit the text is kept");
      assert.equal(stored(over), null);
    });
  }

  test("an item over a limit is stored, only without content", () => {
    const [item] = toItemData(
      { items: [{ link: LINK, title: "Title", content: "a".repeat(20_001) }] },
      KEEP,
      NO_CUTOFF,
    );
    assert.equal(item?.link, LINK);
    assert.equal(item?.title, "Title");
    assert.equal(item?.content, null);
  });

  test("a full feed of the heaviest items costs little", () => {
    const ms = cpuMs(() => toItemData({ items: heavyItems(KEEP) }, KEEP, NO_CUTOFF));
    assert.ok(ms < 1500, `${Math.round(ms)} ms of CPU for ${KEEP} items`);
  });

  test("items past the cut are not cleaned", () => {
    const ms = cpuMs(() => toItemData({ items: heavyItems(2000) }, 1, NO_CUTOFF));
    assert.ok(ms < 1500, `${Math.round(ms)} ms of CPU to keep 1 of 2 000 items`);
  });
});
