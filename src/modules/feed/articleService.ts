import { type Cheerio, type CheerioAPI, load } from "cheerio";
import {
  type AnyNode,
  type ChildNode,
  type Element,
  hasChildren,
  isTag,
  type ParentNode,
} from "domhandler";
import type { FastifyInstance } from "fastify";
import { escapeHtml } from "../../utils/escape-html.js";
import {
  descendantElements,
  HtmlLimitError,
  parseBoundedHtml,
  setChildren,
  topLevelElements,
} from "../../utils/html-limits.js";
import {
  isHtmlContentType,
  type SafeFetchOptions,
  type SafeFetchResult,
  safeFetch,
  UnsafeUrlError,
  UpstreamError,
} from "../../utils/safe-fetch.js";
import { findEmptyLinks } from "./emptyLinks.js";
import { counted, MAX_ARTICLE_URL_CHARS, type UrlBudget, UrlBudgetError } from "./urlBudget.js";

const ARTICLE_ACCEPT = "text/html,application/xhtml+xml";
// Main-container text shorter than this falls back to the page's paragraphs
const MIN_CONTENT_LENGTH = 200;
// The wrapper a clone is parsed in; the article is its content
const CLONE_ROOT_ID = "__root__";
const CLONE_ROOT = `#${CLONE_ROOT_ID}`;

/**
 * Never part of an article: code, styles, embeds, and `<template>`, which a browser never
 * renders and whose content the old selector walk left unsanitized (ABE-R46).
 */
const DROPPED_TAGS = new Set(["script", "style", "noscript", "iframe", "svg", "template"]);
// The fallback picks the longest of these when no MAIN_CONTAINER_SELECTORS match
const FALLBACK_CONTAINER_TAGS = new Set(["article", "div"]);

function isDropped(element: Element): boolean {
  return DROPPED_TAGS.has(element.name.toLowerCase());
}

/**
 * Detaches every dropped element below the nodes of `sel`, rebuilding each affected child list
 * once. (cheerio's `remove()` on a list searches and splices the parent's children per element:
 * quadratic for 49 000 sibling `<script>`, 6.6 s.)
 */
function removeDropped(sel: Cheerio<AnyNode>): void {
  for (const root of sel.toArray()) {
    const dropped = new Set(topLevelElements(root, isDropped));
    const parents = new Set<ParentNode>();
    for (const el of dropped) if (el.parent) parents.add(el.parent);
    for (const parent of parents) {
      setChildren(
        parent,
        parent.children.filter((child) => !(isTag(child) && dropped.has(child))),
      );
    }
    for (const el of dropped) {
      el.parent = null;
      el.prev = null;
      el.next = null;
    }
  }
}

/**
 * Parses a page or a clone within the element and depth caps (ABE-R44, ABE-R47); past either
 * one the page is refused before any selector runs, as a site failure.
 */
function loadPage(html: string, app: FastifyInstance, url: string): CheerioAPI {
  try {
    return load(parseBoundedHtml(html));
  } catch (error) {
    if (!(error instanceof HtmlLimitError)) throw error;
    app.log.warn({ url, limit: error.limit, max: error.max }, "article: page over a parse limit");
    throw new UpstreamError(error.message);
  }
}

export type ParsedArticle = {
  url: string;
  canonicalUrl?: string;
  siteName?: string;
  title?: string;
  description?: string;
  author?: string;
  publishedAt?: string;
  html: string;
  content: string;
};

function firstNonEmpty(...vals: Array<string | undefined | null>): string | undefined {
  for (const v of vals) {
    if (typeof v === "string") {
      const t = v.trim();
      if (t.length > 0) return t;
    }
  }
  return undefined;
}

function textFromSelection(sel: Cheerio<AnyNode>): string {
  removeDropped(sel);
  return sel.text().replace(/\s+/g, " ").trim();
}

function textFromDoc($: CheerioAPI): string {
  removeDropped($.root());
  return $("body").text().replace(/\s+/g, " ").trim();
}

/** Which URLs an output keeps (ABE-R49): the allowed schemes, and whether an in-page `#fragment` is. */
type UrlRule = { schemes: ReadonlySet<string>; fragment: boolean };

const WEB_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:"]);
/** `<a href>`: any other scheme removes the href. */
const LINK_URL: UrlRule = { schemes: new Set([...WEB_SCHEMES, "mailto:", "tel:"]), fragment: true };
/** `<img src>`: any other scheme drops the image; `#x` is kept as before. */
const IMAGE_URL: UrlRule = { schemes: WEB_SCHEMES, fragment: true };
/** `canonicalUrl`: an absolute web URL or nothing. */
const CANONICAL_URL: UrlRule = { schemes: WEB_SCHEMES, fragment: false };
/** Schemes returned as written (not normalized by `URL`), as before: the pinned output has them. */
const VERBATIM_SCHEMES = /^(mailto:|tel:)/i;

/**
 * `value` resolved against `base`, or undefined when it is empty, broken or not allowed by
 * `rule`. The scheme is read from the parsed URL, which has already dropped the spaces, tabs
 * and control characters that hide one (` java\tscript:`).
 */
function absolutizeUrl(
  base: URL,
  value: string | null | undefined,
  rule: UrlRule,
): string | undefined {
  // " " resolved to the page itself
  if (!value?.trim()) return undefined;
  if (value.startsWith("#")) return rule.fragment ? value : undefined;
  try {
    const url = new URL(value, base);
    if (!rule.schemes.has(url.protocol)) return undefined;
    return VERBATIM_SCHEMES.test(value) ? value : url.toString();
  } catch {
    return undefined;
  }
}

const ALLOWED_TAGS = new Set([
  "article",
  "section",
  "header",
  "footer",
  "main",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "br",
  "hr",
  "ul",
  "ol",
  "li",
  "strong",
  "b",
  "em",
  "i",
  "code",
  "pre",
  "blockquote",
  "figure",
  "figcaption",
  "img",
  "a",
]);

const ALLOWED_ATTR: Record<string, Set<string>> = {
  a: new Set(["href", "title"]),
  img: new Set(["src", "alt", "title", "width", "height"]),
  code: new Set(["class"]),
  pre: new Set(["class"]),
};

/**
 * The longest `<base href>` used. Every relative link gets the base in full, so a 100 KB base
 * and 400 links made 40 MB of article HTML; real bases are a few hundred characters.
 */
export const MAX_BASE_HREF_CHARS = 2048;

/** Where an element's URLs resolve, and the article's URL budget. */
type Absolutize = UrlBudget & { readonly base: URL; readonly hrefBase: URL };

/**
 * `<base href>` of the clone, read once. A broken one counts as missing, as the page URL, and so
 * does one over `MAX_BASE_HREF_CHARS`: with a scheme we refuse, a long base costs CPU on every
 * link even though no URL is kept.
 */
function linkBase($: CheerioAPI, base: URL): URL {
  const baseHref = $.root().find("base").attr("href") || "";
  if (baseHref.length > MAX_BASE_HREF_CHARS) return base;
  try {
    return new URL(baseHref, base);
  } catch {
    return base;
  }
}

/** What the sanitizer does with an element: remove it with its content, keep only its content, or keep it. */
type Fate = "drop" | "unwrap" | "keep";

/**
 * Cleans an element in place and returns its fate. Attributes are cleaned only on kept
 * elements; an image whose source cannot be resolved or is not http(s) is dropped, and a link
 * whose scheme is not allowed loses its href (ABE-R49). A link with an href gets
 * `target` and `rel` after the loop, so a `target` or `rel` of its own listed after `href` no
 * longer removes them (main lost `target="_blank"` on `<a href target>`).
 */
function fateOf($: CheerioAPI, el: Element, ctx: Absolutize): Fate {
  const name = el.name.toLowerCase();
  if (isDropped(el)) return "drop";
  if (!ALLOWED_TAGS.has(name)) return "unwrap";

  let fate: Fate = "keep";
  let opensOutside = false;
  const allowed = ALLOWED_ATTR[name] ?? new Set<string>();
  const attrs: Record<string, string> = el.attribs ?? {};
  for (const attrName of Object.keys(attrs)) {
    const low = attrName.toLowerCase();

    if (low.startsWith("on")) {
      $(el).removeAttr(attrName);
      continue;
    }
    if (!allowed.has(low)) {
      $(el).removeAttr(attrName);
      continue;
    }

    if (name === "a" && low === "href") {
      const abs = absolutizeUrl(ctx.hrefBase, attrs[attrName], LINK_URL);
      if (!abs) {
        $(el).removeAttr(attrName);
      } else {
        $(el).attr("href", counted(ctx, abs));
        opensOutside = true;
      }
    }

    if (name === "img" && low === "src") {
      const abs = absolutizeUrl(ctx.base, attrs[attrName], IMAGE_URL);
      if (!abs) fate = "drop";
      else $(el).attr("src", counted(ctx, abs));
    }
  }
  if (opensOutside) $(el).attr({ target: "_blank", rel: "noopener noreferrer nofollow" });
  return fate;
}

/**
 * The children `parent` ends up with: dropped elements left out, unwrapped ones replaced by
 * their own children, recursively. Reads the parsed children, so the order the lists are
 * rebuilt in does not matter; each node is visited by its nearest kept ancestor only.
 */
function keptChildren(parent: ParentNode, fates: ReadonlyMap<Element, Fate>): ChildNode[] {
  const out: ChildNode[] = [];
  const stack: ChildNode[] = [...parent.children].reverse();
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    const fate = isTag(node) ? fates.get(node) : undefined;
    if (fate === "drop") continue;
    if (fate === "unwrap" && hasChildren(node)) {
      for (let index = node.children.length - 1; index >= 0; index -= 1) {
        const child = node.children[index];
        if (child !== undefined) stack.push(child);
      }
      continue;
    }
    if (fate !== "unwrap") out.push(node);
  }
  return out;
}

/**
 * Unwraps the links left with nothing to read or see (AFE-R94), rebuilding the child lists once
 * more. Unwrapped, not removed: a space or `<br>` inside such a link stays between the words.
 */
function unwrapEmptyLinks(container: ParentNode): void {
  const empty = findEmptyLinks(container);
  if (empty.size === 0) return;
  const fates = new Map<Element, Fate>();
  for (const link of empty) fates.set(link, "unwrap");
  const parents: ParentNode[] = [container];
  for (const el of descendantElements(container)) if (!empty.has(el)) parents.push(el);
  for (const parent of parents) setChildren(parent, keptChildren(parent, fates));
}

/**
 * Sanitizes the content of `$container` in place. Two linear passes: decide every element's
 * fate, then rebuild the child lists once. (Unwrapping with cheerio's `replaceWith` moved
 * children one at a time: quadratic for an element with 100 000 children.) Links left empty
 * by it are unwrapped last, since a link's fate is decided before its children are cleaned.
 */
function sanitizeAndAbsolutize($: CheerioAPI, $container: Cheerio<AnyNode>, base: URL) {
  const container = $container.get(0);
  if (container === undefined || !hasChildren(container)) return;
  const ctx: Absolutize = { base, hrefBase: linkBase($, base), urlChars: 0 };
  const fates = new Map<Element, Fate>();
  const parents: ParentNode[] = [container];
  for (const el of descendantElements(container)) {
    const fate = fateOf($, el, ctx);
    fates.set(el, fate);
    if (fate === "keep") parents.push(el);
  }
  for (const parent of parents) setChildren(parent, keptChildren(parent, fates));
  unwrapEmptyLinks(container);
}

/**
 * Parses `inner` on its own and sanitizes it. Past the URL budget the article is refused, as a
 * site failure like a page over the parse limits.
 */
function sanitizedClone(inner: string, app: FastifyInstance, url: string, base: URL): CheerioAPI {
  const clone = loadPage(`<div id="${CLONE_ROOT_ID}">${inner}</div>`, app, url);
  try {
    sanitizeAndAbsolutize(clone, clone(CLONE_ROOT), base);
  } catch (error) {
    if (!(error instanceof UrlBudgetError)) throw error;
    app.log.warn({ url, max: MAX_ARTICLE_URL_CHARS }, "article: links over the URL budget");
    throw new UpstreamError("Article links too long");
  }
  return clone;
}

// Tried in order; the first selector that matches anything wins
export const MAIN_CONTAINER_SELECTORS = [
  "article",
  ".post",
  ".article",
  ".entry-content",
  ".post-content",
  "main",
  '[role="main"]',
  "#content",
] as const;

function pickMainContainer($: CheerioAPI): Cheerio<AnyNode> | null {
  for (const sel of MAIN_CONTAINER_SELECTORS) {
    const el = $(sel).first();
    if (el.length > 0) return el;
  }
  const root = $.root().get(0);
  if (root === undefined) return null;
  // Only outermost candidates: a candidate's text contains the text of every candidate inside
  // it, and it comes first in document order, so with `>` an inner one never wins. Measuring
  // each one once keeps this linear (all `article, div` was O(nodes × depth))
  let best: Cheerio<AnyNode> | null = null;
  let bestLen = 0;
  for (const el of topLevelElements(root, (e) => FALLBACK_CONTAINER_TAGS.has(e.name))) {
    const t = $(el).text().replace(/\s+/g, " ").trim();
    if (t.length > bestLen) {
      best = $(el);
      bestLen = t.length;
    }
  }
  return best;
}

export async function parseArticleByUrl(
  app: FastifyInstance,
  inputUrl: string,
  /** Tests point the fetch at a local server; the route always uses the defaults. */
  fetchOptions: Omit<SafeFetchOptions, "accept"> = {},
): Promise<ParsedArticle> {
  const startedAt = Date.now();
  let baseUrl: URL;
  try {
    baseUrl = new URL(inputUrl);
  } catch {
    // A stored feed link can be anything the feed published
    throw new UnsafeUrlError("Invalid URL");
  }

  app.log.info({ url: inputUrl }, "article: fetch start");

  // SSRF guard: the URL comes from the user
  let res: SafeFetchResult;
  try {
    res = await safeFetch(inputUrl, { ...fetchOptions, accept: ARTICLE_ACCEPT });
  } catch (error) {
    if (error instanceof UnsafeUrlError) throw error;
    const errorMessage = error instanceof Error ? error.message : String(error);
    app.log.warn({ url: inputUrl, error: errorMessage }, "article: fetch failed");
    // DNS failure, refused connection, timeout, oversized page: the site, not the caller
    throw new UpstreamError(errorMessage);
  }
  if (res.status < 200 || res.status >= 300) {
    app.log.warn({ url: inputUrl, status: res.status }, "article: upstream status");
    throw new UpstreamError(`Upstream responded ${res.status}`);
  }
  // A PDF or an image parsed as HTML took 30 s on prod and returned binary «text» (ABE-R45)
  if (!isHtmlContentType(res.contentType)) {
    app.log.warn({ url: inputUrl, contentType: res.contentType }, "article: not HTML");
    throw new UpstreamError("Not an HTML page");
  }

  const fetchMs = Date.now() - startedAt;
  const htmlRaw = res.body;
  const $ = loadPage(htmlRaw, app, inputUrl);

  const canonicalRaw = firstNonEmpty(
    $('meta[property="og:url"]').attr("content"),
    $('link[rel="canonical"]').attr("href"),
  );
  // A bad og:url gives none; it does not fall back to <link rel=canonical>
  const canonicalAbs = absolutizeUrl(baseUrl, canonicalRaw, CANONICAL_URL);

  const siteName =
    firstNonEmpty($('meta[property="og:site_name"]').attr("content")) ?? baseUrl.hostname;

  const title = firstNonEmpty(
    $('meta[property="og:title"]').attr("content"),
    $("title").first().text(),
    $("h1").first().text(),
  );

  const description = firstNonEmpty(
    $('meta[name="description"]').attr("content"),
    $('meta[property="og:description"]').attr("content"),
  );

  const author = firstNonEmpty(
    $('[itemprop="author"]').first().text(),
    $(".author, .byline, .post-author").first().text(),
    $('meta[name="author"]').attr("content"),
  );

  const publishedAt = firstNonEmpty(
    $("time[datetime]").attr("datetime"),
    $('meta[property="article:published_time"]').attr("content"),
    $('meta[name="pubdate"]').attr("content"),
  );

  const main = pickMainContainer($);
  let html = "";
  let content = "";

  if (main && main.length > 0) {
    // A reparse can nest deeper than its source (and `<template>` content is reparsed too)
    const clone = sanitizedClone(main.html() ?? "", app, inputUrl, baseUrl);
    html = clone(CLONE_ROOT).html() ?? "";
    content = textFromSelection(clone(CLONE_ROOT));
  }

  if (!html || content.length < MIN_CONTENT_LENGTH) {
    let tmp = "";
    // Outermost paragraphs only: `<p>` can nest through tables (quirks mode), and joining the
    // text of every level turned a 1 MB page into 100 MB of content (15 s, 2.6 GB)
    const root = $.root().get(0);
    const paragraphs = root === undefined ? [] : topLevelElements(root, (e) => e.name === "p");
    for (const p of paragraphs) {
      const t = $(p).text().replace(/\s+/g, " ").trim();
      // Text, not markup: escaped tags in a paragraph stay text (ABE-R50)
      if (t) tmp += `<p>${escapeHtml(t)}</p>`;
    }
    if (tmp) {
      // Only <p> and text: the reparse and the sanitizer find no page markup here
      const clone = sanitizedClone(tmp, app, inputUrl, baseUrl);
      html = clone(CLONE_ROOT).html() ?? html;
      content = content || textFromSelection(clone(CLONE_ROOT));
    }
  }

  if (!content) content = textFromDoc($);

  const ms = Date.now() - startedAt;
  app.log.info(
    { url: inputUrl, ms, fetchMs, hasTitle: Boolean(title), htmlLen: html.length },
    "article: ok",
  );

  const out: ParsedArticle = { url: baseUrl.toString(), html, content };
  if (canonicalAbs) out.canonicalUrl = canonicalAbs;
  if (siteName) out.siteName = siteName;
  if (title) out.title = title;
  if (description) out.description = description;
  if (author) out.author = author;
  if (publishedAt) out.publishedAt = publishedAt;

  return out;
}
