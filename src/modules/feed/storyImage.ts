import { type CheerioAPI, load } from "cheerio";
import { HtmlLimitError, parseBoundedHtml } from "../../utils/html-limits.js";
import { assertSafeUrl } from "../../utils/safe-fetch.js";

/**
 * Story image helpers (pure, no I/O): the URL rule, the picture from an RSS item, the picture
 * from the `<meta>` tags of a story page's `<head>`.
 */

/** The longest stored/served picture URL, counted on the serialized `href`. */
export const STORY_IMAGE_MAX_LENGTH = 2048;
/**
 * Longer raw values are refused before parsing: they come from untrusted pages (a head may
 * be 512 KB), and a resolved `href` this far over the limit is not worth the parse.
 */
export const STORY_IMAGE_MAX_INPUT_LENGTH = 4 * STORY_IMAGE_MAX_LENGTH;
const DOT = ".";

const IMAGE_PROTOCOL = "https:";
const LOCALHOST = "localhost";
const IMAGE_MEDIUM = "image";
const IMAGE_MIME_PREFIX = "image/";
/** The contract's order: the first key with a valid value wins. */
const META_IMAGE_KEYS = ["og:image", "og:image:secure_url", "twitter:image"] as const;

/** `localhost` and its subdomains: a visitor's browser would load them from its own machine. */
function isLocalhostName(hostname: string): boolean {
  // Trailing dots (`localhost.`) name the same host. A loop, not `/\.+$/`: that regex is
  // quadratic on a long run of dots followed by a letter
  let end = hostname.length;
  while (end > 0 && hostname[end - 1] === DOT) end -= 1;
  const name = hostname.slice(0, end);
  return name === LOCALHOST || name.endsWith(`.${LOCALHOST}`);
}

/**
 * The one rule for every story image: an absolute `https` URL without credentials, not a
 * private IP literal or `localhost` (the visitor's browser loads it, so it must not point
 * into their network), at most `STORY_IMAGE_MAX_LENGTH` characters once serialized. Returns
 * the serialized `href`, never the raw string. Without `base`, a relative value is refused
 * (the answer mapper uses it so).
 */
export function toStoryImageUrl(raw: unknown, base?: string): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value === "" || value.length > STORY_IMAGE_MAX_INPUT_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    return null;
  }
  if (url.protocol !== IMAGE_PROTOCOL || isLocalhostName(url.hostname)) return null;
  const href = url.href;
  try {
    // The same check as a server fetch: credentials and private IP literals are refused
    assertSafeUrl(href);
  } catch {
    return null;
  }
  return href.length <= STORY_IMAGE_MAX_LENGTH ? href : null;
}

/** What rss-parser gives for one media element: attributes under `$`. */
type MediaAttributes = { url?: unknown; medium?: unknown; type?: unknown };

/** The RSS fields a story image can come from, as rss-parser returns them. */
export type RssImageFields = {
  mediaContent?: unknown;
  mediaThumbnail?: unknown;
  enclosure?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function attributesOf(entry: unknown): MediaAttributes | null {
  if (!isRecord(entry)) return null;
  const attributes = entry.$;
  return isRecord(attributes) ? attributes : null;
}

function asList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return value === undefined || value === null ? [] : [value];
}

function lower(value: unknown): string | null {
  return typeof value === "string" ? value.trim().toLowerCase() : null;
}

/** `medium` wins over `type`; an entry with neither counts as an image. */
function isImageMedia(attributes: MediaAttributes): boolean {
  const medium = lower(attributes.medium);
  if (medium) return medium === IMAGE_MEDIUM;
  const type = lower(attributes.type);
  if (type) return type.startsWith(IMAGE_MIME_PREFIX);
  return true;
}

/**
 * The picture of an RSS item, in the contract's order: `media:content` (images, document
 * order), then `media:thumbnail`, then an image `enclosure`. The first candidate that passes
 * the URL rule wins; relative values resolve against the feed URL. `media:group` is ignored.
 */
export function storyImageOf(item: RssImageFields, feedUrl?: string): string | null {
  const candidates: unknown[] = [];
  for (const entry of asList(item.mediaContent)) {
    const attributes = attributesOf(entry);
    if (attributes && isImageMedia(attributes)) candidates.push(attributes.url);
  }
  for (const entry of asList(item.mediaThumbnail)) {
    candidates.push(attributesOf(entry)?.url);
  }
  const enclosure = item.enclosure;
  if (isRecord(enclosure) && lower(enclosure.type)?.startsWith(IMAGE_MIME_PREFIX)) {
    candidates.push(enclosure.url);
  }
  for (const candidate of candidates) {
    const image = toStoryImageUrl(candidate, feedUrl);
    if (image) return image;
  }
  return null;
}

/**
 * The picture named in a page's `<meta>` tags: keys in the contract's order, each matched in
 * both `property=` and `name=`, tags in document order. Values are trimmed; the first one that
 * passes the URL rule wins. A relative value resolves against `pageUrl` (the final URL after
 * redirects); `<base href>` is ignored. The HTML is parsed, never run. A head over the parse
 * limits (ABE-R47) has no picture, like a page without one.
 */
export function metaImageOf(html: string, pageUrl: string): string | null {
  const $ = loadWithinLimits(html);
  if ($ === null) return null;
  const valuesByKey = new Map<string, string[]>();
  $("meta").each((_index, element) => {
    const content = $(element).attr("content")?.trim();
    if (!content) return;
    // Both attributes count, even on one tag: property="og:site_name" name="twitter:image"
    const keys = new Set([lower($(element).attr("property")), lower($(element).attr("name"))]);
    for (const key of keys) {
      if (!key) continue;
      const values = valuesByKey.get(key) ?? [];
      values.push(content);
      valuesByKey.set(key, values);
    }
  });
  for (const key of META_IMAGE_KEYS) {
    for (const value of valuesByKey.get(key) ?? []) {
      const image = toStoryImageUrl(value, pageUrl);
      if (image) return image;
    }
  }
  return null;
}

function loadWithinLimits(html: string): CheerioAPI | null {
  try {
    return load(parseBoundedHtml(html));
  } catch (error) {
    if (error instanceof HtmlLimitError) return null;
    throw error;
  }
}
