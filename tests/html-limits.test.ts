import assert from "node:assert";
import { describe, test } from "node:test";
import { load } from "cheerio";
import type { AnyNode } from "domhandler";
import {
  descendantElements,
  exceedsHtmlDepth,
  HtmlLimitError,
  MAX_HTML_ATTR_CHARS,
  MAX_HTML_ATTRS,
  MAX_HTML_DEPTH,
  MAX_HTML_ELEMENTS,
  parseBoundedHtml,
  setChildren,
} from "../src/utils/html-limits.js";

// `<html>` = 1 and `<body>` = 2, so a page whose deepest element is at `depth` has
// `depth - BODY_DEPTH` nested elements inside `<body>`
const BODY_DEPTH = 2;
// `<template>` / `<svg>` sit inside `<body>` and add one level of their own
const WRAPPER_DEPTH = BODY_DEPTH + 1;
const HUGE = 100_000;
const WIDE = 50_000;

function nested(count: number, tag = "div", leaf = ""): string {
  return `<${tag}>`.repeat(count) + leaf + `</${tag}>`.repeat(count);
}

function pageWithDepth(depth: number, leaf = ""): string {
  return `<!doctype html><html><head></head><body>${nested(depth - BODY_DEPTH, "div", leaf)}</body></html>`;
}

function rootOf(html: string): AnyNode {
  const root = load(html).root().get(0);
  assert.ok(root, "cheerio always has a root");
  return root;
}

describe("exceedsHtmlDepth", () => {
  test("a page exactly at the limit passes, one level more does not", () => {
    assert.strictEqual(exceedsHtmlDepth(rootOf(pageWithDepth(MAX_HTML_DEPTH))), false);
    assert.strictEqual(exceedsHtmlDepth(rootOf(pageWithDepth(MAX_HTML_DEPTH + 1))), true);
  });

  test("the limit argument moves the edge", () => {
    const root = rootOf(pageWithDepth(10));
    assert.strictEqual(exceedsHtmlDepth(root, 10), false);
    assert.strictEqual(exceedsHtmlDepth(root, 9), true);
  });

  test("text and comments in the deepest element add nothing", () => {
    const html = pageWithDepth(MAX_HTML_DEPTH, "text <!-- a comment --> more text");
    assert.strictEqual(exceedsHtmlDepth(rootOf(html)), false);
  });

  test("nesting inside <template> content counts", () => {
    const inside = MAX_HTML_DEPTH - WRAPPER_DEPTH;
    const page = (count: number) => `<body><template>${nested(count)}</template></body>`;
    assert.strictEqual(exceedsHtmlDepth(rootOf(page(inside))), false);
    assert.strictEqual(exceedsHtmlDepth(rootOf(page(inside + 1))), true);
  });

  test("nesting inside <svg> counts", () => {
    const inside = MAX_HTML_DEPTH - WRAPPER_DEPTH;
    const page = (count: number) => `<body><svg>${nested(count, "g")}</svg></body>`;
    assert.strictEqual(exceedsHtmlDepth(rootOf(page(inside))), false);
    assert.strictEqual(exceedsHtmlDepth(rootOf(page(inside + 1))), true);
  });

  test("100 000 nested elements answer true without overflowing the stack", () => {
    for (const tag of ["div", "span"]) {
      assert.strictEqual(exceedsHtmlDepth(rootOf(`<body>${nested(HUGE, tag)}</body>`)), true);
    }
  });

  test("a wide, flat page passes", () => {
    const html = `<body><article>${"<p>x</p>".repeat(WIDE)}</article></body>`;
    assert.strictEqual(exceedsHtmlDepth(rootOf(html)), false);
  });
});

describe("descendantElements", () => {
  function assertSameElements(actual: readonly AnyNode[], expected: readonly AnyNode[]): void {
    assert.strictEqual(actual.length, expected.length);
    assert.ok(actual.every((element, index) => element === expected[index]));
  }

  const TEMPLATE_PAGE = `<!doctype html><html><head><title>t</title><style>p{}</style></head>
    <body><!-- c --><div id="a">text<p id="b"><b>x</b><i>y</i></p>
    <template><div id="hidden"><p>in template</p></div></template>
    <svg><g><circle></circle></g></svg><ul><li>1</li><li>2</li></ul></div>
    <script>1</script></body></html>`;

  test("returns what .find('*') on the document returns, in the same order", () => {
    const $ = load(TEMPLATE_PAGE);
    const root = $.root().get(0);
    assert.ok(root);
    assertSameElements(descendantElements(root), $.root().find("*").toArray());
  });

  test("from an element: as .find('*'), plus the <template> content it skips", () => {
    const $ = load(TEMPLATE_PAGE);
    const element = $("#a").get(0);
    assert.ok(element);
    const actual = descendantElements(element);
    const inTemplate = new Set($.root().find("#hidden, #hidden *").toArray());
    assert.strictEqual(inTemplate.size, 2);
    assertSameElements(
      actual.filter((node) => !inTemplate.has(node)),
      $("#a").find("*").toArray(),
    );
    assert.ok([...inTemplate].every((node) => actual.includes(node)));
  });

  test("a node without children has no descendants", () => {
    const $ = load("<p>only text</p>");
    const text = $("p").contents().get(0);
    assert.ok(text);
    assert.deepStrictEqual(descendantElements(text), []);
  });

  test("walks 100 000 nested elements without overflowing the stack", () => {
    const root = rootOf(`<body>${nested(HUGE)}</body>`);
    // html, head, body and the nested divs
    assert.strictEqual(descendantElements(root).length, HUGE + 3);
  });
});

describe("setChildren", () => {
  test("links every child to its parent and siblings, and the parent to the new list", () => {
    const $ = load("<div id=p><i>a</i>t<b>b</b><u>c</u></div><s>moved</s>");
    const parent = $("#p").get(0);
    const [i, text, , u] = $("#p").contents().toArray();
    const moved = $("s").get(0);
    assert.ok(parent && i && text && u && moved);
    // drop <b>, reorder, and take in a node from elsewhere
    const list = [u, i, moved, text];
    setChildren(parent, list);
    assert.strictEqual(parent.children, list);
    for (const [index, child] of list.entries()) {
      assert.strictEqual(child.parent, parent);
      assert.strictEqual(child.prev, list[index - 1] ?? null);
      assert.strictEqual(child.next, list[index + 1] ?? null);
    }
    assert.strictEqual($("#p").text(), "camovedt");
    assert.strictEqual($("#p > i").next().text(), "moved");
  });

  test("an empty list empties the parent", () => {
    const $ = load("<div id=p><i>a</i></div>");
    const parent = $("#p").get(0);
    assert.ok(parent);
    setChildren(parent, []);
    assert.strictEqual($("#p").html(), "");
  });
});

describe("parseBoundedHtml scripting", () => {
  // Five elements inside <noscript>: text with scripts on, elements with scripts off
  const html = `<noscript>${"<i>x</i>".repeat(5)}</noscript>`;
  const limits = (maxElements: number, scriptingEnabled = true) => ({
    maxElements,
    maxDepth: MAX_HTML_DEPTH,
    scriptingEnabled,
  });
  // html, head, body and noscript
  const OUTER = 4;

  test("by default (as cheerio's load()) <noscript> content is text", () => {
    // No scriptingEnabled given: the default must be on
    const noOption = { maxElements: OUTER, maxDepth: MAX_HTML_DEPTH };
    assert.doesNotThrow(() => parseBoundedHtml(html, noOption));
    assert.doesNotThrow(() => parseBoundedHtml(html));
    assert.ok(MAX_HTML_ELEMENTS > OUTER);
  });

  test("with scripts off (as jsdom's DOMParser) its content counts", () => {
    assert.doesNotThrow(() => parseBoundedHtml(html, limits(OUTER + 5, false)));
    assert.throws(() => parseBoundedHtml(html, limits(OUTER + 4, false)), HtmlLimitError);
  });
});

describe("parseBoundedHtml attribute characters", () => {
  // A long name and a one-character value: a cap that counts only values would let both pass
  const NAME = `data-${"n".repeat(1000)}`;
  const html = `<i ${NAME}="v">x</i>`;
  const ATTR_CHARS = NAME.length + 1;
  const limits = (maxAttrChars: number) => ({
    maxElements: MAX_HTML_ELEMENTS,
    maxDepth: MAX_HTML_DEPTH,
    maxAttrChars,
  });

  test("names and values count: exactly at the cap parses, one character over throws", () => {
    assert.doesNotThrow(() => parseBoundedHtml(html, limits(ATTR_CHARS)));
    assert.throws(
      () => parseBoundedHtml(html, limits(ATTR_CHARS - 1)),
      (error: unknown) =>
        error instanceof HtmlLimitError &&
        error.limit === "attributes" &&
        error.max === ATTR_CHARS - 1 &&
        error.message === "Page is too large",
    );
  });

  // One million characters once is fine; the parser re-creating the open <a> in each following
  // paragraph makes five copies of it
  const VALUE = "A".repeat(1_000_000);
  const COPIES = 4;

  test("one long attribute passes the default cap", () => {
    assert.doesNotThrow(() => parseBoundedHtml(`<p><a title="${VALUE}">t</a></p>`));
  });

  test("the same attribute copied into following paragraphs is over the default cap", () => {
    const html = `<p><a title="${VALUE}">t</p>${"<p>x</p>".repeat(COPIES)}`;
    assert.ok((COPIES + 1) * VALUE.length > MAX_HTML_ATTR_CHARS);
    assert.throws(
      () => parseBoundedHtml(html),
      (error: unknown) => error instanceof HtmlLimitError && error.limit === "attributes",
    );
  });
});

describe("parseBoundedHtml attribute count", () => {
  // One-letter names: thousands of attributes in a few KB, far under the character cap
  const PER_ELEMENT = 4000;
  const names = Array.from({ length: PER_ELEMENT }, (_, i) => String.fromCharCode(0x4e00 + i));
  const element = `<i ${names.join(" ")}></i>`;
  const atCap = element.repeat(MAX_HTML_ATTRS / PER_ELEMENT);

  test("exactly the cap parses, one attribute more throws", () => {
    assert.doesNotThrow(() => parseBoundedHtml(atCap));
    assert.throws(
      () => parseBoundedHtml(`${atCap}<i a></i>`),
      (error: unknown) =>
        error instanceof HtmlLimitError &&
        error.limit === "attributes" &&
        error.max === MAX_HTML_ATTRS &&
        error.message === "Page is too large",
    );
  });
});

describe("parseBoundedHtml maxAttrs", () => {
  const element = (count: number) =>
    `<i ${Array.from({ length: count }, (_, i) => String.fromCharCode(0x4e00 + i)).join(" ")}></i>`;
  const limits = (maxAttrs: number) => ({
    maxElements: MAX_HTML_ELEMENTS,
    maxDepth: MAX_HTML_DEPTH,
    maxAttrs,
  });

  test("exactly the given cap parses, one attribute more throws with that cap", () => {
    assert.doesNotThrow(() => parseBoundedHtml(element(10), limits(10)));
    assert.throws(
      () => parseBoundedHtml(element(11), limits(10)),
      (error: unknown) =>
        error instanceof HtmlLimitError && error.limit === "attributes" && error.max === 10,
    );
  });
});

describe("parseBoundedHtml adopted attributes", () => {
  // A repeated <html> or <body> start tag creates no element: its attributes move onto the
  // existing one, so a count kept only for new elements never sees them
  const names = (count: number) =>
    Array.from({ length: count }, (_, i) => String.fromCharCode(0x4e00 + i)).join(" ");
  const limits = { maxElements: MAX_HTML_ELEMENTS, maxDepth: MAX_HTML_DEPTH, maxAttrs: 10 };
  const isAttributeError = (error: unknown) =>
    error instanceof HtmlLimitError && error.limit === "attributes" && error.max === 10;

  for (const tag of ["body", "html"]) {
    test(`a repeated <${tag}>: at the cap parses, one more throws`, () => {
      assert.doesNotThrow(() => parseBoundedHtml(`<p></p><${tag} ${names(10)}>`, limits));
      assert.throws(
        () => parseBoundedHtml(`<p></p><${tag} ${names(11)}>`, limits),
        isAttributeError,
      );
    });
  }

  test("adopted and created attributes share one count", () => {
    assert.throws(() => parseBoundedHtml(`<i a></i><body ${names(10)}>`, limits), isAttributeError);
  });

  test("adopted characters count too", () => {
    const html = `<p></p><body title="${"A".repeat(100)}">`;
    const chars = "title".length + 100;
    const withChars = (maxAttrChars: number) => ({ ...limits, maxAttrChars });
    assert.doesNotThrow(() => parseBoundedHtml(html, withChars(chars)));
    assert.throws(() => parseBoundedHtml(html, withChars(chars - 1)), HtmlLimitError);
  });

  test("the article default cap applies to adopted attributes", () => {
    const perTag = 4000;
    const repeats = MAX_HTML_ATTRS / perTag;
    // Each repeated <body> brings the same names: the parser keeps only new ones, but all count
    const html = `<p></p>${`<body ${names(perTag)}>`.repeat(repeats + 1)}`;
    assert.throws(
      () => parseBoundedHtml(html),
      (error: unknown) =>
        error instanceof HtmlLimitError &&
        error.limit === "attributes" &&
        error.max === MAX_HTML_ATTRS,
    );
  });
});

describe("parseBoundedHtml maxNodes", () => {
  const limits = (maxNodes: number) => ({
    maxElements: MAX_HTML_ELEMENTS,
    maxDepth: MAX_HTML_DEPTH,
    maxNodes,
  });
  /** Parses within `count` nodes and throws `nodes` with `count - 1`. */
  const assertNodes = (html: string, count: number) => {
    assert.doesNotThrow(() => parseBoundedHtml(html, limits(count)), html.slice(0, 40));
    assert.throws(
      () => parseBoundedHtml(html, limits(count - 1)),
      (error: unknown) =>
        error instanceof HtmlLimitError && error.limit === "nodes" && error.max === count - 1,
      html.slice(0, 40),
    );
  };

  test("elements, text, comments and the doctype each count", () => {
    // doctype, <html>, <head>, <body>, <p>, "a", the comment
    assertNodes("<!doctype html><p>a<!--c--></p>", 7);
  });

  test("bogus comments count: <?x>, <!x> and CDATA outside SVG", () => {
    // <html>, <head>, <body>, then 3 comments
    assertNodes("<?x><!x><![CDATA[a]]>", 6);
  });

  test("text the parser appends to the previous text is one node", () => {
    // Character references and line breaks reach the tree in many calls: still one text node
    assertNodes(`<p>${"a&amp;b\n".repeat(500)}</p>`, 5);
  });

  test("text moved out of a <table> counts once per node it makes", () => {
    // "a", <br>, "b", <br> land before the <table>: 3 + 4 + <table>
    assertNodes("<table>a<br>b<br></table>", 8);
    // The parser joins "b" to "a" here, but jsdom keeps two nodes, so both count:
    // 3 + "a" + "b" + <table> + the comment inside it
    assertNodes("<table>a<!>b</table>", 7);
    // Next to text outside the table jsdom joins (5 nodes): counting more is the safe side
    assertNodes("x<table>a", 6);
  });

  test("without maxNodes, nodes are not counted", () => {
    assert.doesNotThrow(() => parseBoundedHtml("<!>".repeat(MAX_HTML_ELEMENTS + 1)));
  });
});
