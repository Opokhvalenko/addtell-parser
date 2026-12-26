import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import DOMPurify from "isomorphic-dompurify";
import type * as Jsdom from "jsdom";
import { parse } from "parse5";
import { adapter } from "parse5-htmlparser2-tree-adapter";
import {
  assertCreativeHtmlBounds,
  MAX_CREATIVE_ATTR_CHARS,
  MAX_CREATIVE_ATTRS,
  MAX_CREATIVE_DEPTH,
  MAX_CREATIVE_ELEMENTS,
  sanitizeCreativeHtml,
} from "../src/modules/adserver/creative.js";
import { DEMO_ADS, demoAdHtml } from "../src/modules/adserver/demo-ads.js";
import { HOUSE_AD_SIZES, houseAdHtml } from "../src/modules/adserver/house-ads.js";
import { HtmlLimitError, parseBoundedHtml } from "../src/utils/html-limits.js";
import { multipart, PNG_1X1 } from "./multipart.js";
import { closeTestApp, createTestAppWithEnv, signInAs } from "./setup.js";

// ABE-R48: ad markup is parsed by jsdom inside DOMPurify, which builds every element the HTML
// spec makes, so the markup is bounded first with a parse that equals jsdom's

const ELEMENT_TEXT = `HTML has more than ${MAX_CREATIVE_ELEMENTS} elements`;
const DEPTH_TEXT = `HTML is nested more than ${MAX_CREATIVE_DEPTH} levels deep`;
const ATTRIBUTE_TEXT = `HTML has more than ${MAX_CREATIVE_ATTRS} attributes or ${MAX_CREATIVE_ATTR_CHARS} attribute characters once parsed`;
const DEMO = "demo@example.com";
const LINE_ITEM_CAP = 2;

/**
 * Every new `<p>` re-creates every open formatting element: 11 493 characters of `<b id=…>`
 * built 157 424 elements. The parser re-creates at most 3 identical ones, so these differ by
 * tag instead of by attribute: an attribute on each copy would reach the attribute cap first.
 */
const FORMATTING_TAGS = [
  "a",
  "b",
  "big",
  "code",
  "em",
  "font",
  "i",
  "nobr",
  "s",
  "small",
  "strike",
  "strong",
  "tt",
  "u",
];
const IDENTICAL_COPIES = 3;
const bomb = (formatting: number, paragraphs: number) => {
  const open = Array.from(
    { length: formatting },
    (_, i) => `<${FORMATTING_TAGS[Math.floor(i / IDENTICAL_COPIES) % FORMATTING_TAGS.length]}>`,
  );
  return `<p>${open.join("")}${"<p>x</p>".repeat(paragraphs)}`;
};
/** 10 610 characters that build 50 746 elements, with no attribute at all. */
const BOMB = bomb(FORMATTING_TAGS.length * IDENTICAL_COPIES, 1_300);
/** The same re-creation on a scale jsdom builds in milliseconds (4 000+ elements). */
const SMALL_BOMB = bomb(20, 200);

/** `levels` nested `div`s around a word: the user's markup is `levels` deep. */
const nested = (levels: number, tag = "div") => `${`<${tag}>`.repeat(levels)}x`;

/** `count` distinct one-character attribute names (CJK letters, as in the reported ad). */
const names = (count: number) =>
  Array.from({ length: count }, (_, i) => String.fromCharCode(0x4e00 + i)).join(" ");

/**
 * The parser copies an open `<a>` with all its attributes into each following paragraph:
 * `<a>` with `count` names, copied `paragraphs` times. 5 000 names and 38 paragraphs (10 KB)
 * built 195 000 attributes and blocked jsdom for about 5 s.
 */
const copiedNames = (count: number, paragraphs: number) =>
  `<p><a ${names(count)}>t</p>${"<p>x</p>".repeat(paragraphs)}`;

/** A `title` of `length` characters, copied the same way into `paragraphs` paragraphs. */
const copiedTitle = (length: number, paragraphs: number) =>
  `<p><a title="${"t".repeat(length)}">t</p>${"<p>x</p>".repeat(paragraphs)}`;

/** `count` sibling elements: `<br>` has no content, so it builds exactly one element each. */
const flat = (count: number) => "<br>".repeat(count);

/**
 * A disallowed tag around 6 600 paragraphs (19 803 characters): DOMPurify spent 2.4 s
 * unwrapping it, its cost grows with the square of the children.
 */
const WRAPPED = `<x>${"<p>".repeat(6_600)}`;

/** The status code and text of what `fn` throws, or `undefined` when it does not throw. */
function thrownStatus(
  fn: () => void,
): { statusCode: number | undefined; message: string } | undefined {
  try {
    fn();
    return undefined;
  } catch (error: unknown) {
    assert.ok(error instanceof Error);
    const statusCode =
      "statusCode" in error && typeof error.statusCode === "number" ? error.statusCode : undefined;
    return { statusCode, message: error.message };
  }
}

function assertRefused(html: string, message: string) {
  assert.deepEqual(
    thrownStatus(() => assertCreativeHtmlBounds(html)),
    {
      statusCode: 400,
      message,
    },
  );
}

describe("assertCreativeHtmlBounds", () => {
  test("the formatting-element bomb is refused by element count", () => {
    assertRefused(BOMB, ELEMENT_TEXT);
  });

  test("attributes: the cap is accepted, one more is refused", () => {
    assert.equal(
      thrownStatus(() => assertCreativeHtmlBounds(`<i ${names(MAX_CREATIVE_ATTRS)}></i>`)),
      undefined,
    );
    assertRefused(`<i ${names(MAX_CREATIVE_ATTRS + 1)}></i>`, ATTRIBUTE_TEXT);
  });

  test("attribute characters: the cap is accepted, one more is refused", () => {
    const title = (length: number) => `<i title="${"A".repeat(length)}"></i>`;
    const atCap = MAX_CREATIVE_ATTR_CHARS - "title".length;
    assert.equal(
      thrownStatus(() => assertCreativeHtmlBounds(title(atCap))),
      undefined,
    );
    assertRefused(title(atCap + 1), ATTRIBUTE_TEXT);
  });

  test("attributes copied into following paragraphs are refused", () => {
    for (const html of [
      copiedNames(5_000, 38),
      copiedNames(5_000, 8),
      copiedNames(101, 990),
      copiedTitle(10_000, 390),
    ]) {
      assertRefused(html, ATTRIBUTE_TEXT);
    }
  });

  test("attributes of a repeated <body> or <html> count: at the cap accepted, one more refused", () => {
    for (const tag of ["body", "html"]) {
      assert.equal(
        thrownStatus(() =>
          assertCreativeHtmlBounds(`<p></p><${tag} ${names(MAX_CREATIVE_ATTRS)}>`),
        ),
        undefined,
        tag,
      );
      assertRefused(`<p></p><${tag} ${names(MAX_CREATIVE_ATTRS + 1)}>`, ATTRIBUTE_TEXT);
    }
    // Inside <body>, a scripts-off <noscript> is an ordinary element: the <body> tag in it is adopted
    assertRefused(`<p></p><noscript><body ${names(MAX_CREATIVE_ATTRS + 1)}>`, ATTRIBUTE_TEXT);
  });

  test("the demo ads, the house ads and one long inline image pass", () => {
    const image = `<img src="data:image/png;base64,${"A".repeat(19_000)}" alt="ad">`;
    const markup = [
      ...DEMO_ADS.map(demoAdHtml),
      ...HOUSE_AD_SIZES.map((size) => houseAdHtml(size)),
      image,
    ];
    for (const html of markup) {
      assert.equal(
        thrownStatus(() => assertCreativeHtmlBounds(html)),
        undefined,
        html.slice(0, 80),
      );
    }
  });

  test("inside <noscript> too: jsdom parses with scripts off, so its content is elements", () => {
    assertRefused(`<noscript>${BOMB}`, ELEMENT_TEXT);
    assertRefused(`<noscript>${nested(100, "b")}`, DEPTH_TEXT);
  });

  test("elements: the cap is accepted, one more is refused", () => {
    assert.equal(
      thrownStatus(() => assertCreativeHtmlBounds(flat(MAX_CREATIVE_ELEMENTS))),
      undefined,
    );
    assertRefused(flat(MAX_CREATIVE_ELEMENTS + 1), ELEMENT_TEXT);
  });

  test("depth: the cap is accepted, one level more is refused", () => {
    assert.equal(
      thrownStatus(() => assertCreativeHtmlBounds(nested(MAX_CREATIVE_DEPTH))),
      undefined,
    );
    assertRefused(nested(MAX_CREATIVE_DEPTH + 1), DEPTH_TEXT);
  });

  test("<template> and <svg> content counts against both caps", () => {
    assertRefused(`<template>${flat(MAX_CREATIVE_ELEMENTS + 1)}</template>`, ELEMENT_TEXT);
    assertRefused(`<svg>${nested(MAX_CREATIVE_DEPTH, "g")}</svg>`, DEPTH_TEXT);
  });

  test("a disallowed tag around thousands of children is refused by element count", () => {
    assertRefused(WRAPPED, ELEMENT_TEXT);
  });

  test("normal and unicode markup passes", () => {
    for (const html of [
      '<a href="https://shop.test/"><img src="https://cdn.test/a.png" alt="a"></a><p><b>Sale</b></p>',
      "<p>ü 日本 🙂</p>",
      "",
    ]) {
      assert.equal(
        thrownStatus(() => assertCreativeHtmlBounds(html)),
        undefined,
        html,
      );
    }
  });

  test("sanitizeCreativeHtml bounds its input itself", () => {
    assert.deepEqual(
      thrownStatus(() => sanitizeCreativeHtml(BOMB)),
      {
        statusCode: 400,
        message: ELEMENT_TEXT,
      },
    );
  });
});

describe("the bounded parse equals jsdom's", () => {
  // The jsdom DOMPurify itself runs on (isomorphic-dompurify keeps its own copy)
  const requireNextToDompurify = createRequire(import.meta.resolve("isomorphic-dompurify"));
  const { JSDOM } = requireNextToDompurify("jsdom") as typeof Jsdom;
  const { window } = new JSDOM("");
  after(() => {
    window.close();
  });

  /** Elements jsdom's `DOMParser` (what DOMPurify calls) builds, template content included. */
  function jsdomElements(html: string): number {
    const document = new window.DOMParser().parseFromString(html, "text/html");
    let count = 0;
    const stack: Element[] = [...document.children];
    for (let element = stack.pop(); element; element = stack.pop()) {
      count += 1;
      stack.push(...element.children);
      if (element instanceof window.HTMLTemplateElement) stack.push(...element.content.children);
    }
    return count;
  }

  /** Attributes on the elements jsdom's `DOMParser` builds, template content included. */
  function jsdomAttributes(html: string): number {
    const document = new window.DOMParser().parseFromString(html, "text/html");
    let count = 0;
    const stack: Element[] = [...document.children];
    for (let element = stack.pop(); element; element = stack.pop()) {
      count += element.attributes.length;
      stack.push(...element.children);
      if (element instanceof window.HTMLTemplateElement) stack.push(...element.content.children);
    }
    return count;
  }

  /** Elements parse5 builds with the bounded parser's settings for ads (scripts off). */
  function boundedElements(html: string): number {
    let count = 0;
    const counting: typeof adapter = {
      ...adapter,
      createElement(tagName, namespaceURI, attrs) {
        count += 1;
        return adapter.createElement(tagName, namespaceURI, attrs);
      },
    };
    parse(html, { treeAdapter: counting, scriptingEnabled: false });
    return count;
  }

  /** The fewest attributes `parseBoundedHtml` (ad settings) accepts the markup with. */
  function boundedAttributes(html: string): number {
    const accepts = (maxAttrs: number) => {
      try {
        parseBoundedHtml(html, {
          maxElements: Number.MAX_SAFE_INTEGER,
          maxDepth: Number.MAX_SAFE_INTEGER,
          maxAttrs,
          scriptingEnabled: false,
        });
        return true;
      } catch (error: unknown) {
        if (error instanceof HtmlLimitError) return false;
        throw error;
      }
    };
    let count = 0;
    while (!accepts(count)) count += 1;
    return count;
  }

  // Distinct names everywhere: the parser drops a repeated tag's names the element already has,
  // and the bounded parse counts them anyway (the safe side), so only distinct names compare
  const attributeSamples: Array<[string, string]> = [
    ["plain", '<div id="a" class="b"><p title="c">a</p></div>'],
    ["copied into paragraphs", copiedNames(20, 5)],
    ["repeated <body> and <html>", "<p a></p><body b c><html d><body e>"],
    ["<body> inside <noscript>", "<p></p><noscript><body f g>"],
    ["template", '<template><p h="1">a</p></template><b i>x</b>'],
  ];
  for (const [name, html] of attributeSamples) {
    test(`attributes: ${name}`, () => {
      assert.equal(boundedAttributes(html), jsdomAttributes(html));
    });
  }

  const samples: Array<[string, string]> = [
    ["plain", "<div><p>a</p><p>b</p></div>"],
    ["noscript", "<noscript><p>a</p><b>b</b></noscript>"],
    ["table", "<table><tr><td><p>a</td></tr></table><b>x"],
    ["svg", "<svg><g><rect></rect></g></svg><p>x</p>"],
    ["template", "<template><p>a</p><b>c</b></template><p>x</p>"],
    ["script and iframe", "<script>x</script><iframe><p>a</p></iframe><p>y</p>"],
    ["formatting re-creation", SMALL_BOMB],
    ["formatting re-creation in noscript", `<noscript>${SMALL_BOMB}`],
  ];
  for (const [name, html] of samples) {
    test(name, () => {
      assert.equal(boundedElements(html), jsdomElements(html));
    });
  }

  test("parseBoundedHtml with scripts off stops at exactly jsdom's count", () => {
    const limits = (maxElements: number) => ({
      maxElements,
      maxDepth: Number.MAX_SAFE_INTEGER,
      scriptingEnabled: false,
    });
    for (const [name, html] of samples) {
      const count = jsdomElements(html);
      assert.doesNotThrow(() => parseBoundedHtml(html, limits(count)), name);
      assert.throws(() => parseBoundedHtml(html, limits(count - 1)), HtmlLimitError, name);
    }
  });
});

describe("line item routes refuse hostile ad markup before anything is stored or pruned", () => {
  let app: FastifyInstance;
  let alice = "";

  const lineItem = (cookie: string, body: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: "/api/adserver/line-items",
      headers: { cookie },
      payload: { name: "Ad", sizes: ["300x250"], adType: "banner", geo: [], ...body },
    });
  const formLineItem = (cookie: string, html: string, withImage = false) => {
    const image = { name: "ad.png", type: "image/png", bytes: PNG_1X1 };
    const form = multipart(
      { name: "Ad", sizes: "300x250", adType: "banner", html },
      withImage ? image : undefined,
    );
    return app.inject({
      method: "POST",
      url: "/api/ads/lineitems",
      headers: { ...form.headers, cookie },
      payload: form.payload,
    });
  };
  const errorOf = (res: { json: () => unknown }) => (res.json() as { error?: string }).error;
  const lineItemIds = async () =>
    (await app.prisma.lineItem.findMany({ select: { id: true } })).map((r) => r.id).sort();

  before(async () => {
    app = await createTestAppWithEnv({
      DEMO_ACCOUNT_EMAIL: DEMO,
      MAX_LINE_ITEMS_PER_USER: String(LINE_ITEM_CAP),
    });
    alice = await signInAs(app, "alice@example.com");
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.lineItem.deleteMany();
    await app.prisma.creative.deleteMany();
  });

  const refused: Array<[string, string, string]> = [
    ["the bomb", BOMB, ELEMENT_TEXT],
    ["the bomb inside <noscript>", `<noscript>${BOMB}`, ELEMENT_TEXT],
    ["a disallowed tag around 6 600 <p>", WRAPPED, ELEMENT_TEXT],
    ["1 000 nested <b>", nested(1_000, "b"), DEPTH_TEXT],
    ["5 000 attribute names copied into 38 paragraphs", copiedNames(5_000, 38), ATTRIBUTE_TEXT],
    [
      "a 10 000-character title copied into 390 paragraphs",
      copiedTitle(10_000, 390),
      ATTRIBUTE_TEXT,
    ],
    [
      "a repeated <body> with too many attributes",
      `<p></p><body ${names(MAX_CREATIVE_ATTRS + 1)}>`,
      ATTRIBUTE_TEXT,
    ],
  ];
  for (const [name, html, message] of refused) {
    test(`JSON: ${name} is a 400, DOMPurify never runs, nothing is stored`, async (t) => {
      const sanitize = t.mock.method(DOMPurify, "sanitize");
      const res = await lineItem(alice, { html });
      assert.equal(res.statusCode, 400);
      assert.equal(errorOf(res), message);
      assert.equal(sanitize.mock.callCount(), 0);
      assert.equal(await app.prisma.lineItem.count(), 0);
      assert.equal(await app.prisma.creative.count(), 0);
    });
  }

  for (const withImage of [false, true]) {
    test(`form: the bomb is a 400 and nothing is stored (image: ${withImage})`, async (t) => {
      const sanitize = t.mock.method(DOMPurify, "sanitize");
      const res = await formLineItem(alice, BOMB, withImage);
      assert.equal(res.statusCode, 400);
      assert.equal(errorOf(res), ELEMENT_TEXT);
      assert.equal(sanitize.mock.callCount(), 0);
      assert.equal(await app.prisma.lineItem.count(), 0);
      assert.equal(await app.prisma.creative.count(), 0);
    });
  }

  test("the markup is checked even when an own creative is reused", async () => {
    assert.equal((await lineItem(alice, { html: "<b>ad</b>" })).statusCode, 201);
    const creative = await app.prisma.creative.findFirst({ select: { id: true } });
    assert.ok(creative);
    const res = await lineItem(alice, { creativeId: creative.id, html: BOMB });
    assert.equal(res.statusCode, 400);
    assert.equal(errorOf(res), ELEMENT_TEXT);
    assert.equal(await app.prisma.lineItem.count(), 1);
  });

  test("at the cap, the demo account gets the 400 and keeps all its ads", async () => {
    const demo = await signInAs(app, DEMO);
    for (let i = 0; i < LINE_ITEM_CAP; i += 1) {
      assert.equal(
        (await lineItem(demo, { name: `Demo ${i}`, html: "<b>ad</b>" })).statusCode,
        201,
      );
    }
    // Signing in may restore demo ads: the cap must be exactly full before the bad request
    assert.equal(await app.prisma.lineItem.count(), LINE_ITEM_CAP);
    const before = await lineItemIds();
    const res = await lineItem(demo, { html: BOMB });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(await lineItemIds(), before);
  });

  test("markup within the limits is stored as before", async () => {
    const html =
      '<a href="https://shop.test/"><img src="https://cdn.test/a.png" alt="a"></a><p><b>Sale</b></p>';
    const res = await lineItem(alice, { html });
    assert.equal(res.statusCode, 201);
    const creative = await app.prisma.creative.findFirst({ select: { html: true } });
    assert.equal(creative?.html, sanitizeCreativeHtml(html));
  });
});
