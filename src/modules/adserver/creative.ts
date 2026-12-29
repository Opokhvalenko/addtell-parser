import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { imageSize } from "image-size";
import DOMPurify from "isomorphic-dompurify";
import { HtmlLimitError, parseBoundedHtml } from "../../utils/html-limits.js";
import { OBJECT_ID } from "../../utils/object-id.js";
import { CREATIVE_IMAGE_PATH, HTML_MIME } from "./creative-preview.js";
import { makeRoomForCreative } from "./service/quota.js";
import { badRequest } from "./utils/validate.js";

/**
 * Ad creatives come from any registered user and end up on other people's pages, so:
 * - HTML is reduced to a small allowlist (no scripts, iframes, forms, SVG, event handlers,
 *   `javascript:`/`data:` links) and is stored only in the database, never as a file;
 * - images are identified by their bytes, not by the client's file name or MIME type, and are
 *   stored in the database under a random key (the free host's disk is wiped on every deploy,
 *   and no user input ever reaches the file system);
 * - an existing creative can be reused only by its owner.
 * Rendering is additionally isolated in a sandboxed iframe on the frontend.
 */

const AD_TAGS = [
  "a",
  "img",
  "div",
  "span",
  "p",
  "br",
  "strong",
  "em",
  "b",
  "i",
  "u",
  "small",
  "h1",
  "h2",
  "h3",
  "h4",
  "ul",
  "ol",
  "li",
];
const AD_ATTRS = ["href", "src", "alt", "title", "width", "height", "style", "target", "rel"];
/** http(s) links and images, plus inline raster images. */
const SAFE_URI = /^(?:https?:|data:image\/(?:png|jpe?g|gif|webp);base64,)/i;

export const MAX_CREATIVE_HTML_LENGTH = 20_000;

/**
 * The most nodes the user's markup may parse into: elements, text, comments and the doctype.
 * Real ads have a dozen (the demo and house ads 10 to 12). DOMPurify unwraps a disallowed tag by
 * moving its children one by one, at a cost that grows with the square of their number, and
 * text and comments count as much as elements: 20 000 characters of `<x>` and `a<!>` took
 * 7–32 s on a Mac core. On one fifth of a CPU, as on the host, the worst ad of 500 nodes took
 * 40–60 ms of CPU and 1 000 took 120–170 ms (0.6–0.9 s of wall time). This cap also stops the
 * formatting elements the HTML spec re-creates in every new paragraph: 11 493 characters of
 * `<b id=…>` and `<p>` built 157 424 elements, 654 MB in jsdom.
 */
export const MAX_CREATIVE_NODES = 500;

/**
 * The deepest nesting of the user's markup (a top-level element = 1). Real ads stay under 15;
 * DOMPurify spent 11 ms on 64 levels, 0.5 s on 1 024 and 25 s on 6 666 before it threw.
 */
export const MAX_CREATIVE_DEPTH = 64;

/**
 * The most attributes the user's markup may parse into. The article cap (200 000) fits a 2 MB
 * page, but the parser copies an open `<a>` with all its attributes into every following
 * paragraph, and jsdom (DOMPurify) spent 4.7–5.1 s and 390 MB on 195 000 of them built from
 * 10 KB of ad. Real ads have a few (the demo and house ads at most 4). On one fifth of a CPU, as
 * on the host, 500 took at most about 0.1 s and 2 000 took 0.3–0.8 s.
 */
export const MAX_CREATIVE_ATTRS = 500;

/**
 * The most attribute characters (names and values) the user's markup may parse into: twice what
 * 20 000 characters of markup hold without copies. The same copying turned 13 KB of ad into
 * 3.8 MB of stored HTML.
 */
export const MAX_CREATIVE_ATTR_CHARS = 40_000;

/**
 * What the parser adds around the user's markup: `<html>`, `<head>` and `<body>`. (Markup that
 * starts with `<frameset>` gets no `<body>`, so it may have one node and one level more;
 * DOMPurify drops a frameset anyway.)
 */
const DOCUMENT_NODES = 3;
/** `<body>` sits at depth 2 (`<html>` = 1), so the user's top level is depth 3. */
const DOCUMENT_DEPTH = 2;

const CREATIVE_LIMITS = {
  // Elements are nodes too: the node count, checked first, is the one that stops the parse
  maxElements: MAX_CREATIVE_NODES + DOCUMENT_NODES,
  maxNodes: MAX_CREATIVE_NODES + DOCUMENT_NODES,
  maxDepth: MAX_CREATIVE_DEPTH + DOCUMENT_DEPTH,
  maxAttrs: MAX_CREATIVE_ATTRS,
  maxAttrChars: MAX_CREATIVE_ATTR_CHARS,
  // DOMPurify parses with jsdom's `DOMParser`, which runs with scripts off: `<noscript>`
  // content becomes elements there, so it must count here too
  scriptingEnabled: false,
} as const;

const NODE_MESSAGE = `HTML has more than ${MAX_CREATIVE_NODES} nodes (elements, text and comments)`;

const CREATIVE_LIMIT_MESSAGES: Record<HtmlLimitError["limit"], string> = {
  nodes: NODE_MESSAGE,
  // Never the first to stop an ad: every element is a node
  elements: NODE_MESSAGE,
  depth: `HTML is nested more than ${MAX_CREATIVE_DEPTH} levels deep`,
  attributes: `HTML has more than ${MAX_CREATIVE_ATTRS} attributes or ${MAX_CREATIVE_ATTR_CHARS} attribute characters once parsed`,
};

const IMAGE_TYPES: Record<string, { mime: string }> = {
  png: { mime: "image/png" },
  jpg: { mime: "image/jpeg" },
  gif: { mime: "image/gif" },
  webp: { mime: "image/webp" },
};

export function creativeImageUrl(key: string): string {
  return `${CREATIVE_IMAGE_PATH}${key}`;
}

/**
 * Whether a creative can be shown: HTML, or an image stored in the database. Image creatives
 * from before that point at files on the old disk, which no longer exist.
 */
export function isServableCreative(creative: {
  html?: string | null;
  url?: string | null;
}): boolean {
  if (creative.html) return true;
  return Boolean(creative.url?.startsWith(CREATIVE_IMAGE_PATH));
}

/**
 * 400 when the markup would build more nodes, attributes or attribute characters, or nest
 * deeper, than an ad may have. Parses the markup as DOMPurify (jsdom) will, but stops early,
 * so a hostile string never reaches it.
 */
export function assertCreativeHtmlBounds(html: string): void {
  try {
    parseBoundedHtml(html, CREATIVE_LIMITS);
  } catch (error: unknown) {
    if (error instanceof HtmlLimitError) throw badRequest(CREATIVE_LIMIT_MESSAGES[error.limit]);
    throw error;
  }
}

/** Untrusted markup is bounded first (`assertCreativeHtmlBounds`): jsdom builds every element. */
export function sanitizeCreativeHtml(html: string): string {
  assertCreativeHtmlBounds(html);
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: AD_TAGS,
    ALLOWED_ATTR: AD_ATTRS,
    ALLOWED_URI_REGEXP: SAFE_URI,
    ALLOW_DATA_ATTR: false,
  }).trim();
}

/** Image type from the file contents; `null` for anything that is not a supported raster image. */
export function detectImage(buffer: Buffer) {
  try {
    const { type, width, height } = imageSize(buffer);
    if (!type) return null;
    const known = IMAGE_TYPES[type];
    if (!known) return null;
    return { ...known, width: width ?? 0, height: height ?? 0 };
  } catch {
    return null;
  }
}

export type CreativeInput = {
  ownerId: string;
  creativeId?: string | undefined;
  html?: string | undefined;
  image?: Buffer | null | undefined;
  /** First slot size, used as the size of an HTML creative. */
  size: { w: number; h: number };
};

/** Returns the id of the creative to use: an own existing one, or a newly stored one. */
export async function resolveCreative(app: FastifyInstance, input: CreativeInput): Promise<string> {
  if (input.creativeId) {
    // Same answer for a malformed id, "does not exist" and "belongs to someone else"
    if (!OBJECT_ID.test(input.creativeId)) throw app.httpErrors.notFound("Creative not found");
    const own = await app.prisma.creative.findFirst({
      where: { id: input.creativeId, ownerId: input.ownerId },
      select: { id: true },
    });
    if (!own) throw app.httpErrors.notFound("Creative not found");
    return own.id;
  }

  if (input.image) {
    const image = detectImage(input.image);
    if (!image) throw app.httpErrors.badRequest("Creative must be a PNG, JPEG, GIF or WebP image");
    await makeRoomForCreative(app, input.ownerId);
    const key = randomUUID();
    // One nested write = one transaction: a creative never exists without its image
    const created = await app.prisma.creative.create({
      data: {
        ownerId: input.ownerId,
        filename: "",
        url: creativeImageUrl(key),
        mime: image.mime,
        width: image.width,
        height: image.height,
        image: {
          create: {
            key,
            mime: image.mime,
            size: input.image.length,
            // Prisma types Bytes as a Uint8Array over a plain ArrayBuffer (a Buffer may be pooled)
            data: new Uint8Array(input.image),
          },
        },
      },
      select: { id: true },
    });
    return created.id;
  }

  if (input.html !== undefined) {
    if (input.html.length > MAX_CREATIVE_HTML_LENGTH) {
      throw app.httpErrors.badRequest(`HTML is longer than ${MAX_CREATIVE_HTML_LENGTH} characters`);
    }
    const html = sanitizeCreativeHtml(input.html);
    if (!html) throw app.httpErrors.badRequest("HTML has no allowed content");
    await makeRoomForCreative(app, input.ownerId);
    const created = await app.prisma.creative.create({
      data: {
        ownerId: input.ownerId,
        // Stored only in the database: no file, no URL on the API origin
        filename: "",
        url: "",
        mime: HTML_MIME,
        html,
        width: input.size.w,
        height: input.size.h,
      },
      select: { id: true },
    });
    return created.id;
  }

  throw app.httpErrors.badRequest("Either an image, HTML or creativeId is required");
}
