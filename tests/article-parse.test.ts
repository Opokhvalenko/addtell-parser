import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { parseArticleByUrl } from "../src/modules/feed/articleService.js";
import { MAX_HTML_DEPTH, MAX_HTML_ELEMENTS } from "../src/utils/html-limits.js";
import { UpstreamError } from "../src/utils/safe-fetch.js";

// The article parser on its own (no database): output pinned against `main` ebc2e22, the
// parse limits (ABE-R44, ABE-R47), the content-type check (ABE-R45), <template> (ABE-R46) and
// the URL schemes kept in links, images and the canonical URL (ABE-R49), and the paragraph
// fallback keeping text as text (ABE-R50).
// The route's 502 mapping is in article-routes.test.ts.

const LOOPBACK = "127.0.0.1";
const LONG = "Paragraph text long enough to pass the two hundred character floor. ".repeat(4);
const LONG_TRIMMED = LONG.trim();
/** `<html>` = 1 and `<body>` = 2: a page whose deepest element is at `depth` nests this many. */
const BODY_DEPTH = 2;
/** Linear work on the wide pages below takes well under a second; the old walks took 30 s+. */
const LINEAR_BOUND_MS = 3000;
/** Wide pages stay under the element cap, so they are parsed, not refused. */
const UNDER_CAP = MAX_HTML_ELEMENTS - 5000;

type Page = { type: string | null; body: string };
let page: Page = { type: "text/html", body: "" };
let server: Server;
let origin = "";
let app: FastifyInstance;
const warnings: Array<Record<string, unknown>> = [];

before(async () => {
  server = createServer((_req, res) => {
    if (page.type !== null) res.setHeader("content-type", page.type);
    res.end(page.body);
  });
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  origin = `http://${LOOPBACK}:${(server.address() as AddressInfo).port}`;
  app = Fastify({
    logger: {
      level: "warn",
      stream: { write: (line: string) => warnings.push(JSON.parse(line)) },
    },
  });
});
after(async () => {
  await app.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => {
  warnings.length = 0;
});

function parse(body: string, type: string | null = "text/html") {
  page = { type, body };
  return parseArticleByUrl(app, `${origin}/dir/page`, {
    isAllowedAddress: (address) => address === LOOPBACK,
  });
}

function upstream(message: string) {
  return (error: unknown) => error instanceof UpstreamError && error.message === message;
}

/** Paragraphs in output HTML: escaped `&lt;p&gt;` in text does not count. */
const paragraphCount = (html: string) => html.split("<p>").length - 1;

const nested = (count: number, tag = "div", leaf = "") =>
  `<${tag}>`.repeat(count) + leaf + `</${tag}>`.repeat(count);

/** The same sites as in the golden run; outputs below came from `main` with these inputs. */
const FIXTURES = {
  sanitized: `<!doctype html><html><head><title>T</title><base href="https://elsewhere.example/b/">
<meta property="og:site_name" content="Site"><meta name="description" content="D"></head><body>
<article class="x" onclick="evil()"><h2 id="h">Head <span class="s">line</span></h2>
<p class="lead" style="color:red">${LONG}<a href="/rel/path?q=1" title="t" target="_self" data-x="1">rel</a>
<a target="_top" href="next.html">target first</a> <a href="javascript:alert(1)">js</a> <a href="JavaScript:alert(1)">js2</a>
<a href="mailto:a@b.example">mail</a> <a href="#frag">frag</a> <a href="http://[bad">bad</a></p>
<img src="/img/a.png" alt="A" onerror="x()" width="10" loading="lazy"><img src="http://[bad" alt="gone">
<div><section><p>in <b>div</b> and <em>section</em></p></section></div><!-- a comment -->
<script>var s = 1;</script><style>p{}</style><noscript>ns</noscript><iframe src="https://f.example"></iframe>
<svg><circle></circle></svg><pre class="language-js"><code class="c">code()</code></pre>
<custom-el foo="1">custom <i>text</i></custom-el><table><tr><td>cell</td></tr></table>
</article></body></html>`,
  fallbackNested: `<body><div id="outer">short <div id="inner">${LONG}</div></div><div>${LONG}x</div></body>`,
  fallbackTie: `<body><div>${LONG}first</div><div>${LONG}other</div></body>`,
  paragraphs: `<body><section><p>One ${LONG}</p><p>  </p><p>Two &lt;b&gt;bold&lt;/b&gt; &amp; more</p></section></body>`,
  shortMain: `<body><article><p>tiny</p></article><p>${LONG}</p></body>`,
  noBody: `<html><head><title>Only title</title></head></html>`,
} as const;

// One deliberate difference from main: the first link keeps `target="_blank"` (main removed it
// again when the link's own `target` came after `href`). Changed on purpose by ABE-R63: a space
// at every block edge, and a text-only `<div>` is a paragraph
const expected = (): Record<keyof typeof FIXTURES, { html: string; content: string }> => ({
  sanitized: {
    html: `<h2>Head line</h2>
<p>${LONG}<a href="${origin}/rel/path?q=1" title="t" target="_blank" rel="noopener noreferrer nofollow">rel</a>
<a href="${origin}/dir/next.html" target="_blank" rel="noopener noreferrer nofollow">target first</a> <a>js</a> <a>js2</a>
<a href="mailto:a@b.example" target="_blank" rel="noopener noreferrer nofollow">mail</a> <a href="#frag" target="_blank" rel="noopener noreferrer nofollow">frag</a> <a>bad</a></p>
<img src="${origin}/img/a.png" alt="A" width="10">
<section><p>in <b>div</b> and <em>section</em></p></section><!-- a comment -->

<pre class="language-js"><code class="c">code()</code></pre>
custom <i>text</i> cell
`,
    content: `Head line ${LONG}rel target first js js2 mail frag bad in div and section code() custom text cell`,
  },
  fallbackNested: { html: `short <p>${LONG}</p>`, content: `short ${LONG_TRIMMED}` },
  fallbackTie: { html: `${LONG}first`, content: `${LONG}first` },
  // Changed on purpose (ABE-R50): escaped tags in the text stay text, `main` made them <b>
  paragraphs: {
    html: `<p>One ${LONG_TRIMMED}</p> <p>Two &lt;b&gt;bold&lt;/b&gt; &amp; more</p>`,
    content: `One ${LONG_TRIMMED} Two <b>bold</b> & more`,
  },
  shortMain: { html: `<p>tiny</p> <p>${LONG_TRIMMED}</p>`, content: `tiny` },
  noBody: { html: ``, content: `` },
});

describe("article output is pinned (ABE-R50, ABE-R63)", () => {
  for (const name of Object.keys(FIXTURES) as Array<keyof typeof FIXTURES>) {
    test(name, async () => {
      const out = await parse(FIXTURES[name]);
      assert.equal(out.html, expected()[name].html);
      assert.equal(out.content, expected()[name].content);
    });
  }
});

describe("changes from main, on purpose", () => {
  test("<template> content is removed, not passed through raw (ABE-R46)", async () => {
    const out = await parse(`<body><article><p>${LONG}</p><template>
      <img src="x" onerror="alert(1)"><script>alert(2)</script>
      <iframe src="https://evil.example"></iframe><a href="javascript:alert(3)">t-link</a>
      </template></article></body>`);
    for (const payload of ["onerror", "<script", "<iframe", "javascript:", "t-link"]) {
      assert.ok(!out.html.includes(payload), `html still has ${payload}`);
    }
    assert.ok(!out.content.includes("t-link"), `content has t-link: ${out.content.slice(-80)}`);
    assert.ok(out.content.startsWith(LONG_TRIMMED), `content starts ${out.content.slice(0, 80)}`);
  });

  test("the paragraph fallback reads nested <p> once, not once per level (ABE-R47)", async () => {
    const levels = 30;
    const text = "word ".repeat(100);
    // Quirks mode (no doctype) lets a <p> open inside a table cell inside a <p>
    const out = await parse(
      `<html><body><section>${"<p>t<table><tr><td>".repeat(levels)}${text}</section></body></html>`,
    );
    assert.ok(out.content.includes(text.trim()), `content starts ${out.content.slice(0, 80)}`);
    assert.ok(out.content.length < 2 * text.length, `content is ${out.content.length} chars`);
  });

  test("a <base> inside the article applies to every link, before and after it", async () => {
    const out = await parse(`<body><article><p>${LONG}<a href="a">before</a>
      <base href="https://other.example/dir/"><a href="b">after</a></p></article></body>`);
    assert.ok(
      out.html.includes('href="https://other.example/dir/a"'),
      `html ${out.html.slice(-200)}`,
    );
    assert.ok(
      out.html.includes('href="https://other.example/dir/b"'),
      `html ${out.html.slice(-200)}`,
    );
  });

  test("a link's own target and rel, in any order, end as _blank and noopener", async () => {
    const out = await parse(`<body><article><p>${LONG}
      <a href="a" target="_self" rel="opener">after</a><a rel="opener" target="_top" href="b">before</a>
      </p></article></body>`);
    const links = out.html.match(/<a [^>]*>/g) ?? [];
    assert.equal(links.length, 2);
    for (const link of links) {
      assert.ok(link.includes('target="_blank"'), link);
      assert.ok(link.includes('rel="noopener noreferrer nofollow"'), link);
    }
  });

  // The sanitizer strips `id` before the text is read, so only the wrapper matches
  test("an element with the clone's own id does not count its text twice", async () => {
    const out = await parse(`<body><article><div id="__root__">${LONG}</div></article></body>`);
    assert.equal(out.content, LONG_TRIMMED);
  });

  test("a javascript: link keeps no target or rel of its own, and gets none", async () => {
    const out = await parse(`<body><article><p>${LONG}
      <a href="javascript:x()" target="_self" rel="opener">js</a><a target="_top" rel="x">none</a>
      </p></article></body>`);
    assert.ok(out.html.includes("<a>js</a> <a>none</a>"), out.html.slice(-80));
  });

  test("a broken <base href> counts as missing (main threw on it: 500)", async () => {
    const out = await parse(`<body><article><p>${LONG}<base href="http://[bad">
      <a href="x">link</a></p></article></body>`);
    assert.ok(out.html.includes(`href="${origin}/dir/x"`), `html ${out.html.slice(-120)}`);
  });
});

// Attribute values below are raw HTML: parse5 decodes the entities before the sanitizer sees them
describe("URL schemes (ABE-R49)", () => {
  const linkPage = (href: string, base = "") =>
    `<body><article><p>${LONG}${base}<a href="${href}">L</a></p></article></body>`;
  const imagePage = (src: string) =>
    `<body><article><p>${LONG}<img src="${src}" alt="i"></p></article></body>`;
  const canonicalPage = (ogUrl: string) =>
    `<html><head><meta property="og:url" content="${ogUrl}">
    <link rel="canonical" href="https://ok.example/c"></head>
    <body><article><p>${LONG}</p></article></body></html>`;

  const BLOCKED_HREFS = [
    "data:text/html,x",
    "DaTa:text/html,x",
    "vbscript:x",
    "VBScript:x",
    "file:///etc/passwd",
    "blob:https://x.example/1",
    "ftp://x.example/f",
    " javascript:x",
    "JAVASCRIPT:x",
    "java&#x09;script:x",
    "&#106;avascript:x",
    "&#x6A;avascript:x",
    "javascript&colon;x",
    "java&Tab;script:x",
    "&#x1;javascript:x",
    "\njavascript:x",
    " ",
  ];
  for (const href of BLOCKED_HREFS) {
    test(`a link to ${JSON.stringify(href)} keeps its text and loses href, target and rel`, async () => {
      const out = await parse(linkPage(href));
      assert.ok(
        out.html.includes("<a>L</a>"),
        `${JSON.stringify(href)} gave ${out.html.slice(-120)}`,
      );
    });
  }

  const KEPT_HREFS: Array<[string, () => string]> = [
    ["https://x.example/a", () => "https://x.example/a"],
    ["http://x.example/a", () => "http://x.example/a"],
    ["next.html", () => `${origin}/dir/next.html`],
    ["//x.example/p", () => "http://x.example/p"],
    ["mailto:a@b.example", () => "mailto:a@b.example"],
    ["TEL:+1", () => "TEL:+1"],
    ["#frag", () => "#frag"],
    [" https://x.example/a", () => "https://x.example/a"],
    [" mailto:a@b.example", () => "mailto:a@b.example"],
    ["&#x68;ttps://x.example/a", () => "https://x.example/a"],
  ];
  for (const [href, expected] of KEPT_HREFS) {
    test(`a link to ${JSON.stringify(href)} is kept`, async () => {
      const out = await parse(linkPage(href));
      const tag = `<a href="${expected()}" target="_blank" rel="noopener noreferrer nofollow">L</a>`;
      assert.ok(out.html.includes(tag), `${JSON.stringify(href)} gave ${out.html.slice(-120)}`);
    });
  }

  const BLOCKED_SRCS = [
    "data:image/png;base64,iVBORw0KGgo=",
    "DATA:image/svg+xml,%3Csvg%2F%3E",
    "VBSCRIPT:x",
    "javascript:x",
    "mailto:x",
    "tel:+1",
    "file:///x",
    " ",
  ];
  for (const src of BLOCKED_SRCS) {
    test(`an image from ${JSON.stringify(src)} is dropped`, async () => {
      const out = await parse(imagePage(src));
      assert.ok(!out.html.includes("<img"), `${JSON.stringify(src)} gave ${out.html.slice(-120)}`);
    });
  }

  const KEPT_SRCS: Array<[string, () => string]> = [
    ["https://x.example/i.png", () => "https://x.example/i.png"],
    ["pic.png", () => `${origin}/dir/pic.png`],
    ["#x", () => "#x"],
  ];
  for (const [src, expected] of KEPT_SRCS) {
    test(`an image from ${JSON.stringify(src)} is kept`, async () => {
      const out = await parse(imagePage(src));
      const tag = `<img src="${expected()}" alt="i">`;
      assert.ok(out.html.includes(tag), `${JSON.stringify(src)} gave ${out.html.slice(-120)}`);
    });
  }

  for (const base of ["data:text/html,x", "javascript:x", "ftp://x.example/"]) {
    test(`a <base href="${base}"> leaves relative links without href, absolute ones kept`, async () => {
      const tag = `<base href="${base}">`;
      const relative = await parse(linkPage("rel", tag));
      assert.ok(
        relative.html.includes("<a>L</a>"),
        `relative link gave ${relative.html.slice(-120)}`,
      );
      const absolute = await parse(linkPage("https://x.example/a", tag));
      assert.ok(
        absolute.html.includes('href="https://x.example/a"'),
        `absolute link gave ${absolute.html.slice(-120)}`,
      );
    });
  }

  test("the paragraph fallback keeps escaped links and images as text (ABE-R50)", async () => {
    const out = await parse(`<body><p>${LONG} &lt;a href="data:text/html,x"&gt;d&lt;/a&gt;
      &lt;img src="javascript:x"&gt;</p></body>`);
    const tail = out.html.slice(-120);
    assert.ok(
      out.html.includes(
        '&lt;a href="data:text/html,x"&gt;d&lt;/a&gt; &lt;img src="javascript:x"&gt;',
      ),
      `fallback gave ${tail}`,
    );
    assert.ok(!/<a[\s>]/.test(out.html), `fallback made a link: ${tail}`);
    assert.ok(!out.html.includes("<img"), `fallback made an image: ${tail}`);
    assert.ok(
      out.content.endsWith('<a href="data:text/html,x">d</a> <img src="javascript:x">'),
      `content ends ${out.content.slice(-80)}`,
    );
  });

  for (const ogUrl of ["javascript:alert(1)", "data:text/html,x", "mailto:x", "#x"]) {
    test(`og:url ${JSON.stringify(ogUrl)} gives no canonicalUrl, with no fallback to the link tag`, async () => {
      const out = await parse(canonicalPage(ogUrl));
      assert.equal(
        out.canonicalUrl,
        undefined,
        `${JSON.stringify(ogUrl)} gave ${out.canonicalUrl}`,
      );
    });
  }

  test("without og:url a relative <link rel=canonical> is made absolute", async () => {
    const out = await parse(`<html><head><link rel="canonical" href="/c"></head>
      <body><article><p>${LONG}</p></article></body></html>`);
    assert.equal(out.canonicalUrl, `${origin}/c`);
  });

  test("a page with no canonical URL gives none", async () => {
    const out = await parse(`<body><article><p>${LONG}</p></article></body>`);
    assert.equal(out.canonicalUrl, undefined);
  });

  test("an https og:url is the canonicalUrl", async () => {
    const out = await parse(canonicalPage("https://x.example/c"));
    assert.equal(out.canonicalUrl, "https://x.example/c");
  });
});

describe("paragraph fallback keeps text (ABE-R50)", () => {
  /** No `article`/`div`, so no main container is picked and the `<p>` fallback runs. */
  const paragraphsPage = (...paragraphs: string[]) =>
    `<body><section>${paragraphs.map((p) => `<p>${p}</p>`).join("")}</section></body>`;

  test("a `<` in the text no longer swallows the rest of the paragraph", async () => {
    const out = await parse(paragraphsPage("if a &lt;b then c and d", "after"));
    assert.equal(out.html, "<p>if a &lt;b then c and d</p> <p>after</p>");
    assert.equal(out.content, "if a <b then c and d after");
  });

  const AS_TEXT: Array<{ name: string; source: string; html: string; content: string }> = [
    {
      name: "a tag shown as text",
      source: '&lt;div class="x"&gt;code&lt;/div&gt;',
      html: '<p>&lt;div class="x"&gt;code&lt;/div&gt;</p>',
      content: '<div class="x">code</div>',
    },
    {
      name: "an escaped script",
      source: "&lt;script&gt;alert(1)&lt;/script&gt;",
      html: "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>",
      content: "<script>alert(1)</script>",
    },
    {
      name: "a close and reopen of <p>",
      source: "a &lt;/p&gt;&lt;p&gt; b",
      html: "<p>a &lt;/p&gt;&lt;p&gt; b</p>",
      content: "a </p><p> b",
    },
    {
      name: "a double-escaped entity",
      source: "x &amp;lt; y &amp;amp; z",
      html: "<p>x &amp;lt; y &amp;amp; z</p>",
      content: "x &lt; y &amp; z",
    },
    {
      name: "a comment and CDATA shown as text",
      source: "&lt;!-- c --&gt; &lt;![CDATA[x]]&gt;",
      html: "<p>&lt;!-- c --&gt; &lt;![CDATA[x]]&gt;</p>",
      content: "<!-- c --> <![CDATA[x]]>",
    },
    {
      name: "Cyrillic, emoji and a tag-like `<b`",
      source: "Кава &lt;3 ☕ — 89 EUR &lt;b 3",
      html: "<p>Кава &lt;3 ☕ — 89 EUR &lt;b 3</p>",
      content: "Кава <3 ☕ — 89 EUR <b 3",
    },
  ];
  for (const row of AS_TEXT) {
    test(`${row.name} stays text`, async () => {
      const out = await parse(paragraphsPage(row.source));
      assert.equal(out.html, row.html);
      assert.equal(out.content, row.content);
    });
  }

  test("real markup in a paragraph gives its text only, as before", async () => {
    const out = await parse(paragraphsPage('Real <b>bold</b> and <a href="/x">link</a>'));
    assert.equal(out.html, "<p>Real bold and link</p>");
    assert.equal(out.content, "Real bold and link");
  });

  test("escaped and real markup in one paragraph: the escaped stays text, the real gives text", async () => {
    const out = await parse(paragraphsPage('a &lt;i&gt; <b>x</b> it\'s "q"'));
    assert.equal(out.html, `<p>a &lt;i&gt; x it's "q"</p>`);
    assert.equal(out.content, `a <i> x it's "q"`);
  });

  test("empty paragraphs are skipped and the rest keep their count", async () => {
    const out = await parse(paragraphsPage("one", " &nbsp; ", "two", "three"));
    assert.equal(out.html, "<p>one</p> <p>two</p> <p>three</p>");
    assert.equal(out.content, "one two three");
  });
});

describe("parse limits", () => {
  const pageWithDepth = (depth: number) =>
    `<!doctype html><html><head></head><body>${nested(depth - BODY_DEPTH, "div", LONG)}</body></html>`;

  test(`a page exactly ${MAX_HTML_DEPTH} deep is read; one level deeper is refused`, async () => {
    const out = await parse(pageWithDepth(MAX_HTML_DEPTH));
    assert.equal(out.content, LONG_TRIMMED);
    await assert.rejects(
      parse(pageWithDepth(MAX_HTML_DEPTH + 1)),
      upstream("Page is nested too deeply"),
    );
    const warning = warnings.find((w) => w.msg === "article: page over a parse limit");
    assert.equal(warning?.limit, "depth");
    assert.equal(warning?.max, MAX_HTML_DEPTH);
  });

  test("100 000 nested elements are refused without overflowing the stack", async () => {
    for (const tag of ["div", "span", "b"]) {
      await assert.rejects(parse(`<body>${nested(100_000, tag)}</body>`), UpstreamError);
    }
  });

  test("open formatting elements re-created in every paragraph are refused (26 KB, ~900 000 elements)", async () => {
    const formatting = Array.from({ length: 300 }, (_, i) => `<b id=${i}>`).join("");
    const started = performance.now();
    await assert.rejects(
      parse(`<body><p>${formatting}</p>${"<p>x</p>".repeat(3000)}</body>`),
      upstream("Page is too large"),
    );
    assert.ok(performance.now() - started < LINEAR_BOUND_MS, "the refusal took too long");
    const warning = warnings.find((w) => w.msg === "article: page over a parse limit");
    assert.equal(warning?.limit, "elements");
    assert.equal(warning?.max, MAX_HTML_ELEMENTS);
  });

  test("escaped formatting tags in the fallback stay text, not 900 000 elements (ABE-R50)", async () => {
    const formatting = Array.from({ length: 300 }, (_, i) => `&lt;b id=${i}&gt;`).join("");
    // No container: `main` parsed this text as 300 open <b> re-created in 3000 paragraphs
    const body = `<body><section><p>${formatting}</p>${"<p>x</p>".repeat(3000)}</section></body>`;
    const started = performance.now();
    const out = await parse(body);
    assert.ok(performance.now() - started < LINEAR_BOUND_MS, "the fallback took too long");
    assert.ok(out.html.includes(formatting), `fallback gave ${out.html.slice(0, 120)}`);
    assert.ok(!out.html.includes("<b"), `fallback made a <b>: ${out.html.slice(0, 120)}`);
    assert.equal(paragraphCount(out.html), 3001);
  });

  test("a page with more elements than the cap is refused", async () => {
    const body = `<body><article>${"<p>x</p>".repeat(MAX_HTML_ELEMENTS)}</article></body>`;
    await assert.rejects(parse(body), upstream("Page is too large"));
  });
});

describe("wide pages under the cap are read in linear time", () => {
  const timed = async (body: string) => {
    const started = performance.now();
    const out = await parse(body);
    return { out, ms: performance.now() - started };
  };

  test("an article with tens of thousands of paragraphs", async () => {
    const { out, ms } = await timed(
      `<body><article>${"<p>x</p>".repeat(UNDER_CAP)}</article></body>`,
    );
    // One letter per paragraph and a space between
    assert.equal(out.content.length, 2 * UNDER_CAP - 1);
    assert.ok(ms < LINEAR_BOUND_MS, `${Math.round(ms)} ms`);
  });

  test("a node with tens of thousands of children at depth 510", async () => {
    const leaves = "<b>x</b>".repeat(UNDER_CAP);
    const { out, ms } = await timed(
      `<body>${nested(MAX_HTML_DEPTH - BODY_DEPTH - 1, "div", leaves)}</body>`,
    );
    assert.equal(out.content.length, UNDER_CAP);
    assert.ok(ms < LINEAR_BOUND_MS, `${Math.round(ms)} ms`);
  });

  test("tens of thousands of sibling <script> on a page read as plain text", async () => {
    // No container and no <p>: the whole body is read, after the scripts are removed
    const { out, ms } = await timed(`<body>${"<script>s()</script>x ".repeat(UNDER_CAP)}</body>`);
    const wanted = "x ".repeat(UNDER_CAP).trim();
    assert.ok(
      out.content === wanted,
      `content is ${out.content.length} chars, not ${wanted.length}`,
    );
    assert.ok(ms < LINEAR_BOUND_MS, `${Math.round(ms)} ms`);
  });

  test("twenty thousand links, each made absolute", async () => {
    const links = 20_000;
    const { out, ms } = await timed(
      `<body><article>${'<a href="/x">l</a> '.repeat(links)}</article></body>`,
    );
    assert.equal(out.html.split(`href="${origin}/x"`).length - 1, links);
    assert.ok(ms < LINEAR_BOUND_MS, `${Math.round(ms)} ms`);
  });
});

describe("content type (ABE-R45)", () => {
  for (const type of ["application/pdf", "image/png", "text/plain", "application/octet-stream"]) {
    test(`${type} → refused, logged with its type`, async () => {
      await assert.rejects(
        parse(`<body><article><p>${LONG}</p></article></body>`, type),
        upstream("Not an HTML page"),
      );
      const warning = warnings.find((w) => w.msg === "article: not HTML");
      assert.equal(warning?.contentType, type);
    });
  }

  for (const type of [
    null,
    "text/html; charset=utf-8",
    "TEXT/HTML",
    "application/xhtml+xml; charset=utf-8",
  ]) {
    test(`${type ?? "no content-type"} → read as HTML`, async () => {
      const out = await parse(`<body><article><p>${LONG}</p></article></body>`, type);
      assert.equal(out.content, LONG_TRIMMED);
    });
  }
});
