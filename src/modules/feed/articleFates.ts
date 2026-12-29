import type { CheerioAPI } from "cheerio";
import type { Element } from "domhandler";
import { counted, type UrlBudget } from "./urlBudget.js";

/**
 * What the article sanitizer does with one element: the allowed tags, attributes and URL
 * schemes. `articleBlocks.ts` rebuilds the page from these decisions.
 */

/**
 * Never part of an article: code, styles, embeds, and `<template>`, which a browser never
 * renders and whose content the old selector walk left unsanitized (ABE-R46).
 */
const DROPPED_TAGS = new Set(["script", "style", "noscript", "iframe", "svg", "template"]);

export function isDropped(element: Element): boolean {
  return DROPPED_TAGS.has(element.name.toLowerCase());
}

/** Which URLs an output keeps (ABE-R49): the allowed schemes, and whether an in-page `#fragment` is. */
type UrlRule = { schemes: ReadonlySet<string>; fragment: boolean };

const WEB_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:"]);
/** `<a href>`: any other scheme removes the href. */
const LINK_URL: UrlRule = { schemes: new Set([...WEB_SCHEMES, "mailto:", "tel:"]), fragment: true };
/** `<img src>`: any other scheme drops the image; `#x` is kept as before. */
const IMAGE_URL: UrlRule = { schemes: WEB_SCHEMES, fragment: true };
/** `canonicalUrl`: an absolute web URL or nothing. */
export const CANONICAL_URL: UrlRule = { schemes: WEB_SCHEMES, fragment: false };
/** Schemes returned as written (not normalized by `URL`), as before: the pinned output has them. */
const VERBATIM_SCHEMES = /^(mailto:|tel:)/i;

/**
 * `value` resolved against `base`, or undefined when it is empty, broken or not allowed by
 * `rule`. The scheme is read from the parsed URL, which has already dropped the spaces, tabs
 * and control characters that hide one (` java\tscript:`).
 */
export function absolutizeUrl(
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
  "table",
  "caption",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
]);

const ALLOWED_ATTR: Record<string, Set<string>> = {
  a: new Set(["href", "title"]),
  img: new Set(["src", "alt", "title", "width", "height"]),
  code: new Set(["class"]),
  pre: new Set(["class"]),
  th: new Set(["colspan", "rowspan"]),
  td: new Set(["colspan", "rowspan"]),
};

/** `colspan` and `rowspan`: 1 is the default, and a page may ask for a thousand empty columns. */
const MIN_CELL_SPAN = 2;
const MAX_CELL_SPAN = 100;

function isCellSpan(value: string | undefined): boolean {
  if (value === undefined || !/^\d{1,3}$/.test(value)) return false;
  return Number(value) >= MIN_CELL_SPAN && Number(value) <= MAX_CELL_SPAN;
}

/** Where an element's URLs resolve, and the article's URL budget. */
export type Absolutize = UrlBudget & { readonly base: URL; readonly hrefBase: URL };

/** What the sanitizer does with an element: remove it with its content, keep only its content, or keep it. */
export type Fate = "drop" | "unwrap" | "keep";

/** Resolves a link's `href` in place, or removes one that is not allowed; true when it stays. */
function cleanHref($: CheerioAPI, el: Element, attrName: string, ctx: Absolutize): boolean {
  const abs = absolutizeUrl(ctx.hrefBase, el.attribs[attrName], LINK_URL);
  if (!abs) {
    $(el).removeAttr(attrName);
    return false;
  }
  $(el).attr("href", counted(ctx, abs));
  return true;
}

/** Resolves an image's `src` in place; false when it is not allowed. */
function cleanSrc($: CheerioAPI, el: Element, attrName: string, ctx: Absolutize): boolean {
  const abs = absolutizeUrl(ctx.base, el.attribs[attrName], IMAGE_URL);
  if (!abs) return false;
  $(el).attr("src", counted(ctx, abs));
  return true;
}

/**
 * Cleans an element in place and returns its fate. Attributes are cleaned only on kept
 * elements; an image whose source cannot be resolved or is not http(s) is dropped, and a link
 * whose scheme is not allowed loses its href (ABE-R49). `target` and `rel` are set after the
 * loop: a `target` or `rel` of the link's own, removed inside it, cannot take them away.
 */
export function fateOf($: CheerioAPI, el: Element, ctx: Absolutize): Fate {
  const name = el.name.toLowerCase();
  if (isDropped(el)) return "drop";
  if (!ALLOWED_TAGS.has(name)) return "unwrap";

  let fate: Fate = "keep";
  let opensOutside = false;
  const allowed = ALLOWED_ATTR[name];
  for (const attrName of Object.keys(el.attribs)) {
    const low = attrName.toLowerCase();
    if (!allowed?.has(low)) $(el).removeAttr(attrName);
    else if (low.endsWith("span") && !isCellSpan(el.attribs[attrName])) $(el).removeAttr(attrName);
    else if (low === "href") opensOutside = cleanHref($, el, attrName, ctx);
    else if (low === "src" && !cleanSrc($, el, attrName, ctx)) fate = "drop";
  }
  if (opensOutside) $(el).attr({ target: "_blank", rel: "noopener noreferrer nofollow" });
  return fate;
}
