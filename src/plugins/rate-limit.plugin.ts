import rateLimit, { type RateLimitOptions, type RateLimitPluginOptions } from "@fastify/rate-limit";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import {
  type ClientIpRejection,
  edgeSecretDigests,
  rateLimitKey,
  resolveClientIp,
} from "../utils/client-ip.js";

declare module "fastify" {
  interface FastifyRequest {
    /**
     * The address this request counts against for rate limits: the visitor the site's
     * middleware names (only with the edge secret), else the address Cloudflare appended, else
     * `ip` (`client-ip.ts`).
     */
    readonly clientIp: string;
  }
  interface FastifyInstance {
    /**
     * Counts a request that matched no route, that a route answered with `callNotFound()` (a
     * missing static file), or that the session check refused, against one per-client bucket,
     * and throws 429 once it is full. A request is counted once however many hooks call it.
     * Apart from `callNotFound()`, a request with a valid session is never counted.
     */
    anonymousLimit: LimitHook;
  }
}

const TOO_MANY_REQUESTS = 429;
const DEFAULT_MAX = 60;
const DEFAULT_WINDOW = "1 minute";

/** The key every per-address limit and share uses (IPv6 per /64). */
export function clientKey(req: FastifyRequest): string {
  return rateLimitKey(req.clientIp);
}

const DEFAULT_AUTH_MAX = 10;
const AUTH_WINDOW = "1 minute";

/** Stricter limit for login/registration/refresh — the routes worth brute-forcing. */
export function authRateLimit(app: FastifyInstance) {
  const configured = (app.config as { AUTH_RATE_LIMIT_MAX?: number }).AUTH_RATE_LIMIT_MAX;
  return { max: configured ?? DEFAULT_AUTH_MAX, timeWindow: AUTH_WINDOW };
}

const ARTICLE_WINDOW = "1 minute";

/** Article pages per client: public, and each one makes the server fetch another site. */
export function articleRateLimit(app: FastifyInstance) {
  return { max: app.config.ARTICLE_RATE_LIMIT_MAX, timeWindow: ARTICLE_WINDOW };
}

type LimitCheck = ReturnType<FastifyInstance["createRateLimit"]>;
/** An `onRequest`/`preHandler` hook: passes, or answers 429 with `retry-after`. */
export type LimitHook = (req: FastifyRequest, reply: FastifyReply) => Promise<void>;

/**
 * Turns a `createRateLimit` check into a hook. The 429 goes through the error handler (JSON
 * `{ error, statusCode }`, like a route's `config.rateLimit`). `showLimit` adds the
 * `x-ratelimit-*` headers to every counted response; without it only the 429 says anything.
 */
export function limitOrThrow(
  app: FastifyInstance,
  check: LimitCheck,
  message: string,
  { showLimit = false }: { showLimit?: boolean } = {},
): LimitHook {
  return async (req, reply) => {
    const result = await check(req);
    if (result.isAllowed) return;
    if (showLimit) {
      reply.header("x-ratelimit-limit", result.max);
      reply.header("x-ratelimit-remaining", result.remaining);
      reply.header("x-ratelimit-reset", result.ttlInSeconds);
    }
    if (!result.isExceeded) return;
    reply.header("retry-after", result.ttlInSeconds);
    throw app.httpErrors.tooManyRequests(message);
  };
}

const ANON_WINDOW = "1 minute";

/**
 * One bucket per client for requests that match no route or that the session check refuses.
 * Both are cheap to make and were not limited at all: an unknown path has no route limit, and
 * the session check answers 401 before the route limit runs. Created once, so the 404 handler
 * and the session check share it. An expired access token is refused too: a client behind an
 * address that filled the bucket gets 429 instead of the 401 that starts its refresh (accepted:
 * 60 refused requests a minute from one address is not a browser).
 */
function anonymousLimit(app: FastifyInstance): LimitHook {
  const check = app.createRateLimit({
    max: app.config.ANON_RATE_LIMIT_MAX,
    timeWindow: ANON_WINDOW,
    keyGenerator: (req) => `anon:${clientKey(req)}`,
  });
  const limit = limitOrThrow(app, check, "Too many requests, try again later", {
    showLimit: true,
  });
  // An unknown path reaches both the 404 onRequest check and the 404 handler's own
  const counted = new WeakSet<FastifyRequest>();
  return async (req, reply) => {
    if (counted.has(req)) return;
    counted.add(req);
    await limit(req, reply);
  };
}

const AUTH_GLOBAL_WINDOW = "1 minute";

/**
 * Logins and sign-ups of all clients together. Each one hashes a password (64 MiB, a thread of
 * the pool), and the per-client limits add up over many addresses. Checked after them, so one
 * client cannot fill it alone. Call once and use the hook on every route it covers: each call
 * has its own count.
 */
export function authGlobalLimit(app: FastifyInstance): LimitHook {
  const check = app.createRateLimit({
    max: app.config.AUTH_GLOBAL_RATE_LIMIT_MAX,
    timeWindow: AUTH_GLOBAL_WINDOW,
    keyGenerator: () => "auth-global",
  });
  return limitOrThrow(app, check, "Too many sign-in attempts on the server, try again shortly");
}

const DEFAULT_LOGIN_PER_EMAIL_MAX = 10;
const LOGIN_PER_EMAIL_WINDOW = "15 minutes";
/**
 * Entries kept in memory (least recently used go first). The default 5000 would let anyone
 * evict an account's counter by trying 5000 made-up emails; one entry is ~100 bytes.
 */
const LOGIN_PER_EMAIL_TRACKED = 50_000;

/**
 * Login attempts per account, whatever the client address. The per-IP limit alone is spread
 * out by proxies: requests through the site reach this server from several Vercel addresses,
 * each with its own quota. Every attempt counts, so a flood can lock an account out for one
 * window; that is the price of not letting the password be guessed.
 *
 * `createRateLimit`, not `app.rateLimit`: the route's own limit has already marked the request
 * as limited, and a second `rateLimit` handler would skip it.
 */
export function loginPerEmailLimit(app: FastifyInstance, emailOf: (req: FastifyRequest) => string) {
  const configured = (app.config as { AUTH_EMAIL_RATE_LIMIT_MAX?: number })
    .AUTH_EMAIL_RATE_LIMIT_MAX;
  // `cache` is honoured by createRateLimit (it sizes the limiter's own store), though its
  // option type does not list it
  const options: RateLimitOptions = {
    max: configured ?? DEFAULT_LOGIN_PER_EMAIL_MAX,
    timeWindow: LOGIN_PER_EMAIL_WINDOW,
    cache: LOGIN_PER_EMAIL_TRACKED,
    keyGenerator: (req) => `login-email:${emailOf(req)}`,
  };
  return limitOrThrow(
    app,
    app.createRateLimit(options),
    "Too many login attempts, try again later",
  );
}

const REGISTER_WINDOW = "1 day";

/**
 * New accounts per client address per day. Registration is open (no email check) and every
 * account may store ads up to its own cap, so the number of accounts is what bounds the
 * database. Kept in memory like the other limits: a restart resets it.
 */
export function registerPerIpLimit(app: FastifyInstance) {
  const check = app.createRateLimit({
    max: app.config.REGISTER_PER_IP_DAILY_MAX,
    timeWindow: REGISTER_WINDOW,
    keyGenerator: (req) => `register-ip:${clientKey(req)}`,
  });
  return limitOrThrow(app, check, "Too many new accounts from this address today");
}

const SITE_FALLBACK = "visitors of the site share the bucket of a Vercel address";
const REJECTION_WARNINGS: Record<ClientIpRejection, string> = {
  "edge-secret-unconfigured": `Edge secret header received but EDGE_PROXY_SECRET is not set: ${SITE_FALLBACK}`,
  "edge-secret": `Edge secret header does not match EDGE_PROXY_SECRET: ${SITE_FALLBACK}`,
  "visitor-header": `Edge secret matched but the visitor header is not a public address: ${SITE_FALLBACK}`,
  "direct-shape":
    "cf-connecting-ip came with an X-Forwarded-For chain of another shape: requests share the bucket of the proxy peer",
};
const MS_PER_HOUR = 3_600_000;
/**
 * At most one warning per reason in this time, carrying how many rejections it held back. A
 * flood of forged headers must not fill the log; a real drift (one side rotated, a changed
 * proxy setup) rejects every request from the site, so it stands out by that count even when a
 * forged header took the first warning.
 */
const REJECTION_WARNING_INTERVAL_MS = MS_PER_HOUR;

type RejectionLog = { lastWarnedAt: number; heldBack: number };

/** `clientIp` on every request, computed on first use and kept for that request. */
function decorateClientIp(app: FastifyInstance): void {
  const digests = edgeSecretDigests([
    app.config.EDGE_PROXY_SECRET,
    app.config.EDGE_PROXY_SECRET_PREVIOUS,
  ]);
  const resolved = new WeakMap<FastifyRequest, string>();
  const rejections = new Map<ClientIpRejection, RejectionLog>();

  const noteRejection = (reason: ClientIpRejection): void => {
    const now = Date.now();
    const log = rejections.get(reason);
    if (log && now - log.lastWarnedAt < REJECTION_WARNING_INTERVAL_MS) {
      log.heldBack++;
      return;
    }
    app.log.warn(
      { reason, rejectedSinceLastWarning: log?.heldBack ?? 0 },
      REJECTION_WARNINGS[reason],
    );
    rejections.set(reason, { lastWarnedAt: now, heldBack: 0 });
  };

  app.decorateRequest("clientIp", {
    getter(this: FastifyRequest): string {
      const cached = resolved.get(this);
      if (cached !== undefined) return cached;
      const { ip, rejected } = resolveClientIp(this, digests);
      if (rejected !== undefined) noteRejection(rejected);
      resolved.set(this, ip);
      return ip;
    },
  });
}

export default fp(async (app) => {
  const cfg = app.config as typeof app.config & {
    RATE_LIMIT_MAX?: number;
    RATE_LIMIT_WINDOW?: string;
  };
  decorateClientIp(app);

  const options: RateLimitPluginOptions = {
    max: cfg.RATE_LIMIT_MAX ?? DEFAULT_MAX,
    timeWindow: cfg.RATE_LIMIT_WINDOW ?? DEFAULT_WINDOW,
    // Route limits (`config.rateLimit`) and `createRateLimit` inherit this key. Never a raw
    // forwarded header (a client can write one): `clientIp` checks each one it uses
    keyGenerator: clientKey,
    errorResponseBuilder(_request, context) {
      return {
        statusCode: TOO_MANY_REQUESTS,
        error: "Too Many Requests",
        message: `Rate limit exceeded, retry in ${context.after}`,
      };
    },
  };

  await app.register(rateLimit, options);
  app.decorate("anonymousLimit", anonymousLimit(app));
});
