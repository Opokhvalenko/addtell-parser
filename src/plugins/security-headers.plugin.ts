import { randomBytes } from "node:crypto";
import type { FastifyReply } from "fastify";
import fp from "fastify-plugin";

declare module "fastify" {
  interface FastifyReply {
    /**
     * A fresh random value for this response, made on first read. A page puts it on its own
     * `<script>` tags; the CSP then allows those scripts and no other inline script.
     */
    readonly cspNonce: string;
  }
}

/** 128 bits, the size CSP asks for. */
const NONCE_BYTES = 16;

/** An uploaded ad image: even a mislabelled one can never run as a page on the API origin. */
const IMAGE_CSP = "default-src 'none'; img-src 'self'; sandbox";
const API_PREFIX = "/api/";
const IMAGE_ROUTE = "/api/creative-images/:key";
/**
 * A key never changes its bytes, but an owner may delete the ad: a day bounds how long a
 * deleted image can still be served from a browser or proxy cache.
 */
const IMAGE_CACHE = "public, max-age=86400";
const STORY_IMAGE_ROUTE = "/api/feed-images/:id";
/** Short: the story may leave the feed, or its picture may change. */
const STORY_IMAGE_CACHE = "public, max-age=300";
const NO_STORE = "no-store, no-cache, must-revalidate, proxy-revalidate";

/**
 * The cache header of an answer; undefined leaves the route's own. Of the API only a stored ad
 * image and the redirect to a story's picture may be cached, and never their errors: a picture may
 * be found later than its story.
 */
function cacheControlOf(
  route: string | undefined,
  url: string,
  status: number,
): string | undefined {
  if (route === IMAGE_ROUTE && status === 200) return IMAGE_CACHE;
  if (route === STORY_IMAGE_ROUTE && status === 302) return STORY_IMAGE_CACHE;
  // The address as sent covers unknown routes; the matched route covers an address with encoded
  // letters (`/%61pi/feed` is `/api/feed`)
  if (url.startsWith(API_PREFIX) || route?.startsWith(API_PREFIX)) return NO_STORE;
  return undefined;
}

/** JSON, redirects, files: such a response may load or run nothing, and nothing may frame it. */
const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/**
 * The site embeds `/create-lineitem` through its own domain (a Vercel rewrite, the Vite proxy in
 * development), so the framing page is same-origin. `FRAME_ANCESTORS` overrides it for a
 * deployment where the frontend is on another origin.
 */
const DEFAULT_FRAME_ANCESTORS = "'self'";

/**
 * HTML of this server: its own scripts and styles, nothing from elsewhere. `extra` adds what one
 * kind of page needs on top. Inline styles stay allowed (the templates and the ads use `style`
 * attributes; a style cannot run script).
 */
function htmlCsp(
  frameAncestors: string,
  extra: { scriptSrc: string; imgSrc: string; frameSrc?: string },
): string {
  return [
    "default-src 'self'",
    `script-src ${extra.scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src ${extra.imgSrc}`,
    "connect-src 'self'",
    ...(extra.frameSrc ? [`frame-src ${extra.frameSrc}`] : []),
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    `frame-ancestors ${frameAncestors}`,
    "upgrade-insecure-requests",
  ].join("; ");
}

export default fp(
  async (app) => {
    const configured = (app.config as { FRAME_ANCESTORS?: string }).FRAME_ANCESTORS?.trim();
    const frameAncestors = configured || DEFAULT_FRAME_ANCESTORS;
    // The line-item form previews a picked file (blob:), a pasted data URL, a remote creative
    // image, and an HTML creative in a srcdoc frame. Inline scripts run only with the nonce of
    // this response; a page that asked for none runs no inline script at all
    const pageCsp = (nonce: string | undefined) =>
      htmlCsp(frameAncestors, {
        scriptSrc: nonce === undefined ? "'self'" : `'self' 'nonce-${nonce}'`,
        imgSrc: "'self' data: blob: https:",
        frameSrc: "'self'",
      });

    const nonces = new WeakMap<FastifyReply, string>();
    app.decorateReply("cspNonce", {
      getter(this: FastifyReply): string {
        let nonce = nonces.get(this);
        if (nonce === undefined) {
          nonce = randomBytes(NONCE_BYTES).toString("base64");
          nonces.set(this, nonce);
        }
        return nonce;
      },
    });

    app.addHook("onSend", async (request, reply, _payload) => {
      const isLineItemPage = request.url.startsWith("/create-lineitem");
      const isTwEmbedCss = request.url.startsWith("/public/assets/tw-embed.css");
      const isDocs = request.url.startsWith("/docs");
      const isHtml = String(reply.getHeader("content-type") ?? "").startsWith("text/html");

      const route = request.routeOptions?.url;
      const isImage = route === IMAGE_ROUTE;
      // /docs gets Swagger UI's own policy from swagger.plugin.ts (`staticCSP`), set after this
      const csp = isImage ? IMAGE_CSP : isHtml ? pageCsp(nonces.get(reply)) : API_CSP;
      reply.header("Content-Security-Policy", csp);

      if (csp === API_CSP || frameAncestors === "'none'") {
        reply.header("X-Frame-Options", "DENY");
      } else if (frameAncestors === "'self'") {
        reply.header("X-Frame-Options", "SAMEORIGIN");
      } else {
        reply.removeHeader("X-Frame-Options");
      }

      if (isTwEmbedCss || isDocs) {
        reply.header("Cross-Origin-Resource-Policy", "cross-origin");
      }

      if (isLineItemPage || isTwEmbedCss || isDocs) {
        reply.removeHeader("Cross-Origin-Embedder-Policy");
        reply.header("Cross-Origin-Opener-Policy", "same-origin");
      } else {
        reply.header("Cross-Origin-Embedder-Policy", "require-corp");
        reply.header("Cross-Origin-Opener-Policy", "same-origin");
      }

      reply.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
      reply.header("X-Content-Type-Options", "nosniff");
      // The old XSS auditor is gone from browsers and could itself be abused: switched off
      reply.header("X-XSS-Protection", "0");
      reply.header("Referrer-Policy", "strict-origin-when-cross-origin");
      reply.header(
        "Permissions-Policy",
        [
          "camera=()",
          "microphone=()",
          "geolocation=()",
          "payment=()",
          "usb=()",
          "magnetometer=()",
          "gyroscope=()",
          "accelerometer=()",
        ].join(", "),
      );
      reply.header("X-DNS-Prefetch-Control", "off");

      const cacheControl = cacheControlOf(route, request.url, reply.statusCode);
      if (cacheControl) reply.header("Cache-Control", cacheControl);
      if (cacheControl === NO_STORE) {
        reply.header("Pragma", "no-cache");
        reply.header("Expires", "0");
      }

      if (isImage) {
        // The ad is drawn in a sandboxed frame, an opaque origin: same-origin would block it
        reply.header("Cross-Origin-Resource-Policy", "cross-origin");
      } else if (!isTwEmbedCss && !isDocs) {
        reply.header("Cross-Origin-Resource-Policy", "same-origin");
      }
    });

    app.log.info("Security headers plugin registered");
  },
  { name: "security-headers" },
);
