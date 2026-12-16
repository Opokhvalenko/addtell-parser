import assert from "node:assert";
import { describe, test } from "node:test";
import { load } from "cheerio";
import { MAIN_CONTAINER_SELECTORS } from "../src/modules/feed/articleService.js";

// The selector engine under cheerio (css-what) is lifted through package.json overrides. These
// tests pin the selector shapes src/modules/feed relies on, so a css-what upgrade that changes
// parsing fails here instead of silently changing which article text is picked.

const PAGE = `<!doctype html>
<html>
  <head>
    <base href="https://news.example/section/">
    <meta property="og:image" content="https://cdn.example/og.jpg">
    <meta name="twitter:image" content="https://cdn.example/tw.jpg">
    <style>.x { color: red }</style>
    <script>var junk = 1;</script>
  </head>
  <body>
    <noscript>enable js</noscript>
    <div class="sidebar">short</div>
    <div role="main" id="content">
      <div class="post-content">Main story text <iframe src="https://ads.example"></iframe><svg></svg></div>
    </div>
  </body>
</html>`;

// One element per selector shape in MAIN_CONTAINER_SELECTORS, each marked with the selector
// that should find it: tag, class, hyphenated class, attribute-equals and id
const ONE_OF_EACH = `
  <article data-for="article"></article>
  <div class="post" data-for=".post"></div>
  <div class="article" data-for=".article"></div>
  <div class="entry-content" data-for=".entry-content"></div>
  <div class="post-content" data-for=".post-content"></div>
  <main data-for="main"></main>
  <div role="main" data-for='[role="main"]'></div>
  <div id="content" data-for="#content"></div>`;

function firstMatchingSelector(html: string): string | null {
  const $ = load(html);
  return MAIN_CONTAINER_SELECTORS.find((sel) => $(sel).first().length > 0) ?? null;
}

describe("cheerio selector shapes used by the feed parser", () => {
  test("a comma list removes every listed tag", () => {
    const $ = load(PAGE);
    $("script, style, noscript, iframe, svg").remove();

    assert.strictEqual($("script, style, noscript, iframe, svg").length, 0);
    assert.strictEqual($("body").text().replace(/\s+/g, " ").trim(), "short Main story text");
  });

  test("the universal selector visits every element in a container", () => {
    const $ = load(PAGE);
    const tagsUnderMain = $('[role="main"]')
      .find("*")
      .toArray()
      .map((element) => element.tagName);

    assert.deepStrictEqual(tagsUnderMain, ["div", "iframe", "svg"]);
  });

  test("a tag selector reads the base href from the document root", () => {
    const $ = load(PAGE);

    assert.strictEqual($.root().find("base").attr("href"), "https://news.example/section/");
  });

  test("every main-container selector finds exactly its own element", () => {
    const $ = load(ONE_OF_EACH);

    for (const sel of MAIN_CONTAINER_SELECTORS) {
      const found = $(sel);
      assert.strictEqual(found.length, 1, `${sel} matched ${found.length} elements`);
      assert.strictEqual(found.attr("data-for"), sel);
    }
  });

  test("the first selector in list order wins, whatever the DOM order", () => {
    assert.strictEqual(firstMatchingSelector(PAGE), ".post-content");
    assert.strictEqual(
      firstMatchingSelector('<div id="content">b</div><div role="main">a</div>'),
      '[role="main"]',
    );
    assert.strictEqual(firstMatchingSelector("<main>b</main><article>a</article>"), "article");
  });

  test("no selector matches a page without any candidate", () => {
    assert.strictEqual(firstMatchingSelector("<div>only a div</div>"), null);
  });

  test(".first() returns one element when several match", () => {
    const $ = load('<div class="post">one</div><div class="post">two</div>');

    assert.strictEqual($(".post").first().text(), "one");
  });

  test("attribute-equals and :not selectors match meta tags", () => {
    const $ = load(PAGE);

    assert.strictEqual(
      $('meta[property="og:image"]').attr("content"),
      "https://cdn.example/og.jpg",
    );
    assert.strictEqual(
      $('meta[name="twitter:image"]').attr("content"),
      "https://cdn.example/tw.jpg",
    );
    assert.deepStrictEqual(
      $("meta:not([property])")
        .toArray()
        .map((element) => $(element).attr("name")),
      ["twitter:image"],
    );
  });
});
