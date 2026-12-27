import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import DOMPurify from "isomorphic-dompurify";
import type * as Jsdom from "jsdom";
import {
  assertCreativeHtmlBounds,
  MAX_CREATIVE_HTML_LENGTH,
  MAX_CREATIVE_NODES,
  sanitizeCreativeHtml,
} from "../src/modules/adserver/creative.js";
import { HtmlLimitError, parseBoundedHtml } from "../src/utils/html-limits.js";
import { multipart } from "./multipart.js";
import { closeTestApp, createTestAppWithEnv, signInAs } from "./setup.js";

// DOMPurify pays for every child of a tag it unwraps, text and comments included, and the cost
// grows with the square of their number: 20 000 characters of `<x>` and `a<!>` took 7–32 s

const NODE_TEXT = `HTML has more than ${MAX_CREATIVE_NODES} nodes (elements, text and comments)`;
/** `<html>`, `<head>` and `<body>`: the parser adds them to any markup. */
const DOCUMENT_NODES = 3;
const COMMENT = "<!>";

// The jsdom DOMPurify itself runs on (isomorphic-dompurify keeps its own copy)
const requireNextToDompurify = createRequire(import.meta.resolve("isomorphic-dompurify"));
const { JSDOM } = requireNextToDompurify("jsdom") as typeof Jsdom;
const { window } = new JSDOM("");
after(() => {
  window.close();
});

/** Nodes jsdom's `DOMParser` (what DOMPurify calls) builds: doctype and template content included. */
function jsdomNodes(html: string): number {
  const document = new window.DOMParser().parseFromString(html, "text/html");
  let count = 0;
  const stack: Node[] = [...document.childNodes];
  for (let node = stack.pop(); node; node = stack.pop()) {
    count += 1;
    stack.push(...node.childNodes);
    if (node instanceof window.HTMLTemplateElement) stack.push(...node.content.childNodes);
  }
  return count;
}

/**
 * `head`, then `unit` as often as it fits, then comments: exactly `nodes` user nodes as jsdom
 * counts them (the document's own three not included).
 */
function markupOf(head: string, unit: string, nodes = MAX_CREATIVE_NODES): string {
  const target = nodes + DOCUMENT_NODES;
  const perUnit = jsdomNodes(head + unit + unit) - jsdomNodes(head + unit);
  const units = Math.floor((target - jsdomNodes(head)) / perUnit) - 1;
  let html = head + unit.repeat(Math.max(0, units));
  while (jsdomNodes(html) < target) html += COMMENT;
  assert.equal(jsdomNodes(html), target, `${head}${unit}: built to the cap`);
  return html;
}

/** Each kind of node the parser builds from ad markup, as children of the tag that holds them. */
const KINDS: Array<[string, string, string]> = [
  ["text and comments in a disallowed tag", "<x>", "a<!>"],
  ["comments only", "<x>", COMMENT],
  ["<?x> bogus comments", "<x>", "a<?x>"],
  ["CDATA outside SVG (comments)", "<x>", "<![CDATA[a]]>"],
  ["CDATA in SVG (text)", "<svg>", "<![CDATA[a]]><g></g>"],
  ["inside <template>", "<template>", "a<!>"],
  ["inside <noscript> (scripts off, as jsdom)", "<noscript>", "a<!>"],
  ["elements with text between them", "<x>", "a<b></b>"],
  ["a doctype and the rest", "<!doctype html><x>", "a<!>"],
  ["text moved out of a <table>, a new node each time", "<table>", "a<br>"],
  ["text moved out of a <table>, joined to the previous text", "<table>", "a<!>"],
];

/** `unit` repeated after `head` up to the length cap: the reported shapes. */
const longest = (head: string, unit: string) =>
  head + unit.repeat(Math.floor((MAX_CREATIVE_HTML_LENGTH - head.length) / unit.length));

const REPRO: Array<[string, string]> = [
  ["<x> and a<!> to the length cap", longest("<x>", "a<!>")],
  ["<x> and a<?x> to the length cap", longest("<x>", "a<?x>")],
  [
    "two <x>, each half the length",
    longest("<x>", "a<!>").slice(0, 10_000) + longest("<x>", "a<!>").slice(0, 9_990),
  ],
  ["<noscript> and a<!> to the length cap", longest("<noscript>", "a<!>")],
];

/** The status code and text of what `fn` throws, or `undefined` when it does not throw. */
function thrownStatus(fn: () => void) {
  try {
    fn();
    return undefined;
  } catch (error: unknown) {
    assert.ok(error instanceof Error, "a thrown Error");
    const statusCode =
      "statusCode" in error && typeof error.statusCode === "number" ? error.statusCode : undefined;
    return { statusCode, message: error.message };
  }
}

describe("ad markup node cap", () => {
  for (const [name, head, unit] of KINDS) {
    test(`${name}: the cap is accepted, one node more is refused`, () => {
      const html = markupOf(head, unit);
      assert.doesNotThrow(() => assertCreativeHtmlBounds(html));
      assert.deepEqual(
        thrownStatus(() => assertCreativeHtmlBounds(html + COMMENT)),
        {
          statusCode: 400,
          message: NODE_TEXT,
        },
      );
    });
  }

  test("the bounded parse stops at exactly jsdom's node count", () => {
    const limits = (maxNodes: number) => ({
      maxElements: Number.MAX_SAFE_INTEGER,
      maxDepth: Number.MAX_SAFE_INTEGER,
      maxNodes,
      scriptingEnabled: false,
    });
    for (const [name, head, unit] of KINDS) {
      const html = markupOf(head, unit, 40);
      const count = jsdomNodes(html);
      assert.doesNotThrow(() => parseBoundedHtml(html, limits(count)), name);
      assert.throws(() => parseBoundedHtml(html, limits(count - 1)), HtmlLimitError, name);
    }
  });

  for (const [name, html] of REPRO) {
    test(`${name} is a 400 before DOMPurify runs`, (t) => {
      const sanitize = t.mock.method(DOMPurify, "sanitize");
      assert.deepEqual(
        thrownStatus(() => sanitizeCreativeHtml(html)),
        {
          statusCode: 400,
          message: NODE_TEXT,
        },
      );
      assert.equal(sanitize.mock.callCount(), 0);
    });
  }

  test("one long text is one node, however the parser hands it over", () => {
    assert.doesNotThrow(() => assertCreativeHtmlBounds("a".repeat(MAX_CREATIVE_HTML_LENGTH - 1)));
    // Character references and line breaks reach the tree in thousands of calls
    assert.doesNotThrow(() => assertCreativeHtmlBounds(`<p>${"a&amp;\n".repeat(2_500)}</p>`));
  });
});

describe("line item routes refuse markup over the node cap before anything is stored", () => {
  let app: FastifyInstance;
  let alice = "";
  const [, repro = ""] = REPRO[0] ?? [];

  before(async () => {
    app = await createTestAppWithEnv({});
    alice = await signInAs(app, "alice@example.com");
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.lineItem.deleteMany();
    await app.prisma.creative.deleteMany();
  });

  const assertNothingStored = async () => {
    assert.equal(await app.prisma.lineItem.count(), 0);
    assert.equal(await app.prisma.creative.count(), 0);
  };

  test("JSON: 400 with the node text, DOMPurify never runs", async (t) => {
    const sanitize = t.mock.method(DOMPurify, "sanitize");
    const res = await app.inject({
      method: "POST",
      url: "/api/adserver/line-items",
      headers: { cookie: alice },
      payload: { name: "Ad", sizes: ["300x250"], adType: "banner", geo: [], html: repro },
    });
    assert.equal(res.statusCode, 400);
    assert.equal((res.json() as { error?: string }).error, NODE_TEXT);
    assert.equal(sanitize.mock.callCount(), 0);
    await assertNothingStored();
  });

  test("form: 400 with the node text, DOMPurify never runs", async (t) => {
    const sanitize = t.mock.method(DOMPurify, "sanitize");
    const form = multipart({ name: "Ad", sizes: "300x250", adType: "banner", html: repro });
    const res = await app.inject({
      method: "POST",
      url: "/api/ads/lineitems",
      headers: { ...form.headers, cookie: alice },
      payload: form.payload,
    });
    assert.equal(res.statusCode, 400);
    assert.equal((res.json() as { error?: string }).error, NODE_TEXT);
    assert.equal(sanitize.mock.callCount(), 0);
    await assertNothingStored();
  });
});
