import { type Cheerio, type CheerioAPI, load } from "cheerio";
import { type AnyNode, type Element, hasChildren, isTag, type ParentNode, Text } from "domhandler";
import { escapeHtml } from "../../utils/escape-html.js";
import {
  descendantElements,
  HtmlLimitError,
  parseBoundedHtml,
  setChildren,
  topLevelElements,
} from "../../utils/html-limits.js";
import { prepareBlocks, rebuildWithBreaks, standsApart, textWithBreaks } from "./articleBlocks.js";
import { keepStoryBody } from "./articleBody.js";
import { boilerplateIn } from "./articleBoilerplate.js";
import {
  type Absolutize,
  absolutizeUrl,
  CANONICAL_URL,
  type Fate,
  fateOf,
  isDropped,
} from "./articleFates.js";
import { separateLinks } from "./articleLinks.js";
import { removeEmptyElements } from "./emptyLinks.js";
import { MAX_ARTICLE_URL_CHARS, UrlBudgetError } from "./urlBudget.js";

// Main-container text shorter than this falls back to the page's paragraphs
const MIN_CONTENT_LENGTH = 200;
// The wrapper a clone is parsed in; the article is its content
const CLONE_ROOT_ID = "__root__";
const CLONE_ROOT = `#${CLONE_ROOT_ID}`;

// The fallback picks the longest of these when no MAIN_CONTAINER_SELECTORS match
const FALLBACK_CONTAINER_TAGS = new Set(["article", "div"]);

/**
 * Detaches the elements below `root` that pass `matches`, rebuilding each affected child list
 * once. (cheerio's `remove()` on a list searches and splices the parent's children per element:
 * quadratic for 49 000 sibling `<script>`, 6.6 s.) A removed block leaves a space, so
 * that the words on both sides of it stay apart.
 */
function removeElements(root: AnyNode, matches: (element: Element) => boolean): void {
  const removed = new Set(topLevelElements(root, matches));
  const parents = new Set<ParentNode>();
  for (const el of removed) if (el.parent) parents.add(el.parent);
  for (const parent of parents) {
    setChildren(
      parent,
      parent.children.flatMap((child) => {
        if (!isTag(child) || !removed.has(child)) return [child];
        return standsApart(child) ? [new Text(" ")] : [];
      }),
    );
  }
  for (const el of removed) {
    el.parent = null;
    el.prev = null;
    el.next = null;
  }
}

function removeDropped(sel: Cheerio<AnyNode>): void {
  for (const root of sel.toArray()) removeElements(root, isDropped);
}

/** The line the caller logs when a page is refused, without the page URL it adds. */
export type ExtractWarn = { msg: string; fields: Record<string, string | number> };

/** The page is refused as a site failure; the caller logs `warn` and answers 502. */
class PageRefused extends Error {
  constructor(
    message: string,
    readonly warn: ExtractWarn,
  ) {
    super(message);
  }
}

/**
 * Parses a page or a clone within the element and depth caps (ABE-R44, ABE-R47); past either
 * one the page is refused before any selector runs, as a site failure.
 */
function loadPage(html: string): CheerioAPI {
  try {
    return load(parseBoundedHtml(html));
  } catch (error) {
    if (!(error instanceof HtmlLimitError)) throw error;
    throw new PageRefused(error.message, {
      msg: "article: page over a parse limit",
      fields: { limit: error.limit, max: error.max },
    });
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
  return sel.toArray().map(textWithBreaks).join(" ");
}

function textFromDoc($: CheerioAPI): string {
  removeDropped($.root());
  return $("body").toArray().map(textWithBreaks).join(" ");
}

/**
 * The longest `<base href>` used. Every relative link gets the base in full, so a 100 KB base
 * and 400 links made 40 MB of article HTML; real bases are a few hundred characters.
 */
export const MAX_BASE_HREF_CHARS = 2048;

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

/**
 * Sanitizes the content of `$container` in place, in linear passes: settle the tables and
 * paragraphs, decide every element's fate, then rebuild the child lists once. (Unwrapping with cheerio's `replaceWith` moved
 * children one at a time: quadratic for an element with 100 000 children.) Links and list items
 * left empty are found from the fates, so the breaks are placed with them already gone.
 */
function sanitizeAndAbsolutize($: CheerioAPI, $container: Cheerio<AnyNode>, base: URL) {
  const container = $container.get(0);
  if (container === undefined || !hasChildren(container)) return;
  const ctx: Absolutize = { base, hrefBase: linkBase($, base), urlChars: 0 };
  const elements = descendantElements(container);
  const layout = prepareBlocks(elements);
  const fates = new Map<Element, Fate>();
  for (const el of elements) fates.set(el, layout.has(el) ? "unwrap" : fateOf($, el, ctx));
  removeEmptyElements(elements, fates);
  rebuildWithBreaks(container, fates);
}

/**
 * Parses `inner` on its own and sanitizes it. Past the URL budget the article is refused, as a
 * site failure like a page over the parse limits.
 */
function sanitizedClone(inner: string, base: URL): CheerioAPI {
  const clone = loadPage(`<div id="${CLONE_ROOT_ID}">${inner}</div>`);
  try {
    sanitizeAndAbsolutize(clone, clone(CLONE_ROOT), base);
  } catch (error) {
    if (!(error instanceof UrlBudgetError)) throw error;
    throw new PageRefused("Article links too long", {
      msg: "article: links over the URL budget",
      fields: { max: MAX_ARTICLE_URL_CHARS },
    });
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

/**
 * The HTML the clone is made from. A table, or a part of one, goes with its own tag: without it
 * the parser drops the rows and glues the cells.
 */
function containerHtml($: CheerioAPI, main: Cheerio<AnyNode>): string {
  if (main.is("table")) return $.html(main);
  if (main.is("thead, tbody, tfoot, tr")) return `<table>${$.html(main)}</table>`;
  return main.html() ?? "";
}

type ArticleMeta = Omit<ParsedArticle, "url" | "html" | "content">;

/** The story's metadata from the page's `<meta>` tags and markup; empty values are left out. */
function readMeta($: CheerioAPI, baseUrl: URL): ArticleMeta {
  const canonicalRaw = firstNonEmpty(
    $('meta[property="og:url"]').attr("content"),
    $('link[rel="canonical"]').attr("href"),
  );
  // A bad og:url gives none; it does not fall back to <link rel=canonical>
  const canonicalUrl = absolutizeUrl(baseUrl, canonicalRaw, CANONICAL_URL);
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

  const meta: ArticleMeta = {};
  if (canonicalUrl) meta.canonicalUrl = canonicalUrl;
  if (siteName) meta.siteName = siteName;
  if (title) meta.title = title;
  if (description) meta.description = description;
  if (author) meta.author = author;
  if (publishedAt) meta.publishedAt = publishedAt;
  return meta;
}

/** The cleaned article HTML and its text: the main container, else the page's paragraphs. */
function readContent($: CheerioAPI, baseUrl: URL): { html: string; content: string } {
  const main = pickMainContainer($);
  let html = "";
  let content = "";

  const container = main?.get(0);
  if (main && container && isTag(container)) {
    keepStoryBody(container);
    // A reparse can nest deeper than its source (and `<template>` content is reparsed too)
    const clone = sanitizedClone(containerHtml($, main), baseUrl);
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
      const t = textWithBreaks(p);
      // Text, not markup: escaped tags in a paragraph stay text (ABE-R50)
      if (t) tmp += `<p>${escapeHtml(t)}</p>`;
    }
    if (tmp) {
      // Only <p> and text: the reparse and the sanitizer find no page markup here
      const clone = sanitizedClone(tmp, baseUrl);
      html = clone(CLONE_ROOT).html() ?? html;
      content = content || textFromSelection(clone(CLONE_ROOT));
    }
  }

  if (!content) content = textFromDoc($);
  return { html, content };
}

export type ExtractResult =
  { ok: true; article: ParsedArticle } | { ok: false; message: string; warn: ExtractWarn };

/**
 * The article in a fetched page: all the CPU work of a story, with no I/O and no logging, so it
 * can run in the worker thread. A page over the parse limits or the URL budget comes back as
 * `ok: false` (error classes do not survive the thread); any other error is a bug and is thrown.
 */
export function extractArticle(pageHtml: string, pageUrl: string): ExtractResult {
  const baseUrl = new URL(pageUrl);
  try {
    const $ = loadPage(pageHtml);
    const meta = readMeta($, baseUrl);
    // Before the container is chosen, so the paragraph fallback does not bring it back
    const root = $.root()[0];
    if (root !== undefined) {
      removeElements(root, boilerplateIn(root));
      separateLinks(root);
    }
    const { html, content } = readContent($, baseUrl);
    return { ok: true, article: { url: baseUrl.toString(), html, content, ...meta } };
  } catch (error) {
    if (!(error instanceof PageRefused)) throw error;
    return { ok: false, message: error.message, warn: error.warn };
  }
}
