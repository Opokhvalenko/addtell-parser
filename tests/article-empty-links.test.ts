import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { parseArticleByUrl } from "../src/modules/feed/articleService.js";

// Links left with nothing to read or see after sanitizing (AFE-R94): GitHub heading anchors
// hold only an <svg>, which the sanitizer drops. Such a link is unwrapped: the <a> goes, any
// whitespace or <br> inside it stays, so the text and the layout do not change.

const LOOPBACK = "127.0.0.1";
const LONG = "Paragraph text long enough to pass the two hundred character floor. ".repeat(4);
/** The wide page below is unwrapped in well under a second; this only catches far slower work. */
const LINEAR_BOUND_MS = 3000;
/** Bare links, so the page stays under the element cap and is parsed, not refused. */
const WIDE_LINKS = 40_000;
const LINK_ATTRS = 'target="_blank" rel="noopener noreferrer nofollow"';

let body = "";
let server: Server;
let origin = "";
let app: FastifyInstance;

before(async () => {
  server = createServer((_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  origin = `http://${LOOPBACK}:${(server.address() as AddressInfo).port}`;
  app = Fastify({ logger: false });
});
after(async () => {
  await app.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Parses an article holding a long paragraph (so the container is used) and `inner`. */
function parseArticle(inner: string) {
  body = `<body><article><p>${LONG}</p>${inner}</article></body>`;
  return parseArticleByUrl(app, `${origin}/dir/page`, {
    isAllowedAddress: (address) => address === LOOPBACK,
  });
}

/** `<a>` tags in output HTML; `<abbr>` or `<article>` do not count. */
const linkCount = (html: string) => html.match(/<a[\s>]/g)?.length ?? 0;

describe("empty links after sanitizing", () => {
  test("a link holding only an svg is unwrapped and the heading stays", async () => {
    const out = await parseArticle(
      '<h2>Kiri</h2><a href="#kiri"><svg viewBox="0 0 16 16"><path d="M0 0"></path></svg></a>',
    );
    assert.equal(linkCount(out.html), 0, out.html);
    assert.ok(out.html.includes("<h2>Kiri</h2>"), out.html);
  });

  test("a link with text stays with its target and rel", async () => {
    const out = await parseArticle('<p><a href="/x">docs</a></p>');
    assert.ok(out.html.includes(`<a href="${origin}/x" ${LINK_ATTRS}>docs</a>`), out.html);
  });

  test("a link holding an image with a src stays, even with an empty alt", async () => {
    const out = await parseArticle('<p><a href="/x"><img src="/i.png" alt=""></a></p>');
    assert.ok(
      out.html.includes(
        `<a href="${origin}/x" ${LINK_ATTRS}><img src="${origin}/i.png" alt=""></a>`,
      ),
      out.html,
    );
  });

  test("a link whose text sits in a kept or an unwrapped element stays", async () => {
    const out = await parseArticle(
      '<p><a href="/x"><code>kept</code></a> <a href="/y"><span>unwrapped</span></a></p>',
    );
    assert.ok(
      out.html.includes(`<a href="${origin}/x" ${LINK_ATTRS}><code>kept</code></a>`),
      out.html,
    );
    assert.ok(out.html.includes(`<a href="${origin}/y" ${LINK_ATTRS}>unwrapped</a>`), out.html);
  });

  test("a link with letters or emoji only stays", async () => {
    const out = await parseArticle('<p><a href="/x">ё</a> <a href="/y">🙂</a></p>');
    assert.equal(linkCount(out.html), 2, out.html);
  });

  test("a link with only a zero-width space stays, as trim() keeps it (plan Q1)", async () => {
    const out = await parseArticle('<p><a href="/x">\u200b</a></p>');
    assert.equal(linkCount(out.html), 1, out.html);
  });

  const emptyCases: Array<[string, string]> = [
    ["an image with a javascript: src", '<a href="/x"><img src="javascript:x()" alt="i"></a>'],
    ["an image with no src", '<a href="/x"><img data-src="lazy.png" alt=""></a>'],
    ["spaces only", '<a href="/x">   </a>'],
    ["a no-break space only", '<a href="/x">&nbsp;</a>'],
    ["a byte order mark only", '<a href="/x">\ufeff</a>'],
    ["a line break only", '<a href="/x"><br></a>'],
    ["a comment only", '<a href="/x"><!-- c --></a>'],
    ["text only inside a dropped tag", '<a href="/x"><script>x()</script></a>'],
    ["no href and an svg", "<a><svg></svg></a>"],
    ["only a title", '<a href="/x" title="Permalink"></a>'],
    ["an empty kept element", '<a href="/x"><code></code></a>'],
    // <object> keeps the parser from closing the outer link; the sanitizer unwraps it
    ["only an empty link inside", '<a href="/o"><object><a href="/i"></a></object></a>'],
  ];
  for (const [name, link] of emptyCases) {
    test(`a link with ${name} is unwrapped`, async () => {
      const out = await parseArticle(`<p>${link}</p>`);
      assert.equal(linkCount(out.html), 0, out.html);
    });
  }

  test("a link with text keeps its place when an empty link inside it goes", async () => {
    const out = await parseArticle(
      '<p><a href="/o">text<object><a href="/i"></a></object></a></p>',
    );
    assert.ok(out.html.includes(`<a href="${origin}/o" ${LINK_ATTRS}>text</a>`), out.html);
    assert.equal(linkCount(out.html), 1, out.html);
  });

  test("an image with no src stays where its link was", async () => {
    const out = await parseArticle('<p><a href="/x"><img data-src="lazy.png" alt="i"></a></p>');
    assert.ok(out.html.includes('<p><img alt="i"></p>'), out.html);
  });

  test("a space inside an empty link stays between the words", async () => {
    const out = await parseArticle('<p>foo<a href="/x"> </a>bar</p>');
    assert.ok(out.html.includes("<p>foo bar</p>"), out.html);
    assert.ok(out.content.endsWith(" foo bar"), out.content.slice(-40));
  });

  test("a line break inside an empty link stays in place", async () => {
    const out = await parseArticle('<p>line1<a href="/x"><br></a>line2</p>');
    assert.ok(out.html.includes("<p>line1<br>line2</p>"), out.html);
    assert.ok(out.content.endsWith("line1 line2"), out.content.slice(-40));
  });

  test("tens of thousands of sibling empty links are unwrapped within the bound", async () => {
    const started = performance.now();
    const out = await parseArticle(`<p>${'<a href="/x"></a>'.repeat(WIDE_LINKS)}</p>`);
    const ms = performance.now() - started;
    assert.equal(linkCount(out.html), 0, `${linkCount(out.html)} links left`);
    assert.ok(ms < LINEAR_BOUND_MS, `${Math.round(ms)} ms`);
  });
});
