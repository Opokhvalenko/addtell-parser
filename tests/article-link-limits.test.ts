import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { MAX_BASE_HREF_CHARS, parseArticleByUrl } from "../src/modules/feed/articleService.js";
import { MAX_ARTICLE_URL_CHARS } from "../src/modules/feed/urlBudget.js";
import { UpstreamError } from "../src/utils/safe-fetch.js";

// The bounds on what links and attributes can add to an article: a long
// `<base href>`, the total length of the URLs written into the output, and attributes the
// parser copies into every paragraph. Asserts compare lengths, never the huge strings.

const LOOPBACK = "127.0.0.1";
const LONG = "Paragraph text long enough to pass the two hundred character floor. ".repeat(4);
// Absolute URLs of a fixed length, whatever port the local server gets
const ABSOLUTE_PREFIX = "https://x.example/";
const URL_LENGTH = 2000;
const LINKS_AT_BUDGET = MAX_ARTICLE_URL_CHARS / URL_LENGTH;
const LONG_BASE_CHARS = 100_000;
const RELATIVE_LINKS = 400;
const COPIED_ATTR_CHARS = 100_000;
const PARAGRAPHS = 100;
// 4 000 one-letter names on an open <b>, copied into 60 paragraphs: 244 000 attributes
const SHORT_NAMES = 4000;
const SHORT_NAME_PARAGRAPHS = 60;

let body = "";
let server: Server;
let origin = "";
let app: FastifyInstance;
const warnings: Array<Record<string, unknown>> = [];

before(async () => {
  server = createServer((_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(body);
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

const pageUrl = () => `${origin}/dir/page`;

function parse(page: string) {
  body = page;
  return parseArticleByUrl(app, pageUrl(), {
    isAllowedAddress: (address) => address === LOOPBACK,
  });
}

function upstream(message: string) {
  return (error: unknown) => error instanceof UpstreamError && error.message === message;
}

/** The `<base>` sits inside `<article>`, the only place the parser reads it from. */
const article = (inner: string) =>
  `<html><body><article><p>${LONG}</p>${inner}</article></body></html>`;

/** A base of exactly `length` characters, ending with `/` so a relative link keeps all of it. */
const baseOf = (length: number) =>
  `${ABSOLUTE_PREFIX}${"a".repeat(length - ABSOLUTE_PREFIX.length - 1)}/`;

const absoluteUrl = (length: number) =>
  `${ABSOLUTE_PREFIX}${"a".repeat(length - ABSOLUTE_PREFIX.length)}`;

/** The hrefs in output HTML, without the huge strings in an assert message. */
const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1] ?? "");

describe("<base href> length", () => {
  test("a 100 000-character base counts as missing: links resolve against the page", async () => {
    const links = '<a href="r">x</a> '.repeat(RELATIVE_LINKS);
    const out = await parse(article(`<base href="${baseOf(LONG_BASE_CHARS)}">${links}`));
    const bound = RELATIVE_LINKS * (pageUrl().length + 100);
    assert.ok(out.html.length < bound, `html is ${out.html.length} characters, bound ${bound}`);
    const found = hrefs(out.html);
    assert.strictEqual(found.length, RELATIVE_LINKS);
    assert.ok(
      found.every((href) => href === `${origin}/dir/r`),
      "every link resolves against the page URL",
    );
  });

  test("a base of exactly the limit is used, one character more is not", async () => {
    const atLimit = baseOf(MAX_BASE_HREF_CHARS);
    const used = await parse(article(`<base href="${atLimit}"><a href="r">x</a>`));
    assert.deepStrictEqual(
      hrefs(used.html).map((href) => href === `${atLimit}r`),
      [true],
      "the link resolves against the base at the limit",
    );

    const over = await parse(
      article(`<base href="${baseOf(MAX_BASE_HREF_CHARS + 1)}"><a href="r">x</a>`),
    );
    assert.deepStrictEqual(
      hrefs(over.html).map((href) => href === `${origin}/dir/r`),
      [true],
      "the link resolves against the page URL",
    );
  });
});

describe("URL budget", () => {
  const links = (extra: number) => {
    const all = Array.from({ length: LINKS_AT_BUDGET }, () => absoluteUrl(URL_LENGTH));
    all[all.length - 1] = absoluteUrl(URL_LENGTH + extra);
    return all.map((url) => `<a href="${url}">x</a>`).join(" ");
  };

  test("links totalling exactly the budget are served", async () => {
    const out = await parse(article(links(0)));
    assert.strictEqual(hrefs(out.html).length, LINKS_AT_BUDGET);
    assert.strictEqual(warnings.length, 0);
  });

  test("one character more refuses the article and logs the URL", async () => {
    await assert.rejects(parse(article(links(1))), upstream("Article links too long"));
    const logged = warnings.filter((w) => w.url === pageUrl());
    assert.strictEqual(logged.length, 1, "one warn line with the page URL");
    assert.strictEqual(logged[0]?.max, MAX_ARTICLE_URL_CHARS);
  });

  test("relative links count as resolved against the base, not as written", async () => {
    const base = baseOf(MAX_BASE_HREF_CHARS);
    const resolved = base.length + 1;
    const count = Math.floor(MAX_ARTICLE_URL_CHARS / resolved) + 1;
    const links = '<a href="r">x</a> '.repeat(count);
    await assert.rejects(
      parse(article(`<base href="${base}">${links}`)),
      upstream("Article links too long"),
    );
  });

  test("links and images share one budget", async () => {
    const half = LINKS_AT_BUDGET / 2;
    const links = `<a href="${absoluteUrl(URL_LENGTH)}">x</a> `.repeat(half);
    const images = `<img src="${absoluteUrl(URL_LENGTH)}" alt="i">`.repeat(half + 1);
    await assert.rejects(parse(article(links + images)), upstream("Article links too long"));
  });

  test("image sources count too", async () => {
    const images = Array.from(
      { length: LINKS_AT_BUDGET + 1 },
      () => `<img src="${absoluteUrl(URL_LENGTH)}" alt="i">`,
    ).join("");
    await assert.rejects(parse(article(images)), upstream("Article links too long"));
  });
});

describe("attributes the parser copies into every paragraph", () => {
  for (const attr of ["title", "href"]) {
    test(`a long <a ${attr}> left open is refused before it is copied`, async () => {
      const value =
        attr === "href" ? absoluteUrl(COPIED_ATTR_CHARS) : "A".repeat(COPIED_ATTR_CHARS);
      const page = `<html><body><article><p><a ${attr}="${value}">t</p>${"<p>x</p>".repeat(PARAGRAPHS)}</article></body></html>`;
      await assert.rejects(parse(page), upstream("Page is too large"));
      assert.ok(
        warnings.some((w) => w.limit === "attributes"),
        "the warn line names the attribute limit",
      );
    });
  }

  test("thousands of one-letter attributes are refused by their count", async () => {
    const names = Array.from({ length: SHORT_NAMES }, (_, i) => String.fromCharCode(0x4e00 + i));
    const page = `<html><body><article><p><b ${names.join(" ")}>t</p>${"<p>x</p>".repeat(SHORT_NAME_PARAGRAPHS)}</article></body></html>`;
    await assert.rejects(parse(page), upstream("Page is too large"));
    assert.ok(
      warnings.some((w) => w.limit === "attributes"),
      "the warn line names the attribute limit",
    );
  });
});
