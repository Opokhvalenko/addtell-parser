import { load } from "cheerio";
import { escapeHtml } from "../../utils/escape-html.js";
import { HtmlLimitError, type HtmlLimits, parseBoundedHtml } from "../../utils/html-limits.js";

/** The longest item text that is read; the longest live one had 941 characters (30.12.2026). */
const MAX_FEED_CONTENT_LENGTH = 20_000;

/**
 * Far below the limits of an article: one collection cleans up to `FEEDS_KEEP_PER_FEED` items
 * (default 100) at once, and 100 of the heaviest that pass these take under 0.5 s of CPU.
 */
const FEED_CONTENT_LIMITS: HtmlLimits = {
  maxElements: 500,
  maxNodes: 1000,
  maxAttrs: 500,
  maxDepth: 64,
};

// The parser keeps the markup inside the last three as text, for browsers without frames
const CODE_TAGS = "script, style, noscript, template, iframe, noembed, noframes";
const LINE_TAGS = "p, br, li, div, ul, ol, blockquote, pre, tr, td, th, h1, h2, h3, h4, h5, h6";

/**
 * The text of a feed item as HTML that is safe to insert anywhere: one `<p>` per line, all of it
 * escaped, no attributes, links or pictures. Null when there is no text, when the item is over a
 * limit, or when it is not a string (rss-parser gives an object for some elements).
 */
export function feedTextHtml(content: unknown): string | null {
  if (typeof content !== "string" || content.length > MAX_FEED_CONTENT_LENGTH) return null;
  // In HTML a line break of the source is only a space; tags alone make the lines
  const text = plainText(content.replace(/\s+/g, " "));
  if (text === null) return null;
  const html = text
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line !== "")
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join("");
  return html || null;
}

function plainText(html: string): string | null {
  try {
    const $ = load(parseBoundedHtml(html, FEED_CONTENT_LIMITS));
    $(CODE_TAGS).remove();
    $(LINE_TAGS).before("\n").after("\n");
    return $("body").text();
  } catch (error: unknown) {
    if (error instanceof HtmlLimitError) return null;
    throw error;
  }
}
