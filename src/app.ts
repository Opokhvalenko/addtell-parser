import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import AutoLoad from "@fastify/autoload";
import Fastify, {
  type FastifyInstance,
  type FastifyRequest,
  type FastifyServerOptions,
  LogController,
} from "fastify";
import configPlugin, { loadConfig } from "./config/index.js";
import type { Config } from "./config/schema.js";
import { pathOf } from "./telemetry/labels.js";
import { EDGE_SECRET_HEADER, networkOf } from "./utils/client-ip.js";
import { forwardedShape } from "./utils/forwarded-shape.js";
import { isPublicAddress } from "./utils/safe-fetch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
export type AppOptions = Partial<FastifyServerOptions>;

/**
 * Fastify's request log fields plus `clientIp`: `remoteAddress` is Render's internal hop, the
 * same for every request; `clientIp` is the address rate limits count (`client-ip.ts`). Of both
 * only the network is logged, not the full address.
 * `forwardedShape` shows the forwarding headers as address classes, never addresses. The URL
 * goes without its query string: queries may carry tokens or personal data (`?url=`, `?email=`).
 */
function serializeRequest(request: FastifyRequest): Record<string, string | number> {
  // The type says a socket is always there; Fastify's own serializer still guards it
  const port = request.socket?.remotePort;
  const version = request.headers["accept-version"];
  return {
    method: request.method,
    url: pathOf(request.url),
    ...(typeof version === "string" ? { version } : {}),
    host: request.host,
    remoteAddress: networkOf(request.ip),
    ...(port === undefined ? {} : { remotePort: port }),
    clientIp: networkOf(request.clientIp),
    forwardedShape: forwardedShape(request),
  };
}

/**
 * Headers that carry a secret: the edge secret, a bearer token (the metrics scrape; Tinybird
 * calls if an error ever carried its request) and the session cookie. No log line ever prints
 * them, even one that logs request headers on purpose.
 */
const SECRET_HEADERS = [EDGE_SECRET_HEADER, "authorization", "cookie"];
const LOG_REDACT_PATHS = SECRET_HEADERS.flatMap((name) => [
  `headers["${name}"]`,
  `*.headers["${name}"]`,
]);

export function makeLogger(usePretty: boolean, level: Config["LOG_LEVEL"] = "info") {
  const shared = { level, redact: LOG_REDACT_PATHS, serializers: { req: serializeRequest } };
  if (!usePretty) return shared;
  try {
    require.resolve("pino-pretty");
  } catch {
    return shared;
  }
  return {
    ...shared,
    transport: {
      target: "pino-pretty",
      options: {
        translateTime: "SYS:standard",
        singleLine: true,
        colorize: true,
        ignore: "pid,hostname",
        levelFirst: true,
      },
    },
  };
}

/**
 * Inside the Render container a local proxy reaches the app (loopback) and passes on an
 * X-Forwarded-For that ends with `<who connected to Cloudflare>, <Cloudflare egress>,
 * <Render internal>`. Only private peers are trusted, and only for `hops` hops: `true` would
 * trust every entry (clients pick their own IP and rate-limit key), and since Fastify 5.12 a
 * plain hop count trusts nobody. With the default of 1, `req.ip` is Render's internal address,
 * the same for every request; `utils/client-ip.ts` picks the real client from Cloudflare's entry
 * or the site's visitor header, because this callback sees addresses only, not headers.
 */
function trustInternalProxies(hops: number) {
  return (address: string, hop: number) => hop < hops && !isPublicAddress(address);
}

/** Fastify options with the trust-proxy callback typed as the function it is (tests call it). */
type ServerOptions = AppOptions & { trustProxy: (address: string, hop: number) => boolean };

/**
 * How long a request, body included, may take to arrive; then 408. Fastify's default is no limit.
 * Not below Node's 60 s for the headers: Node swaps the two when the headers limit is larger.
 */
const REQUEST_TIMEOUT_MS = 60_000;

/** Options Fastify fixes at construction, from the validated config (`.env` included). */
export function serverOptions(config: Config): ServerOptions {
  const isProd = config.NODE_ENV === "production";
  const usePretty = !isProd || config.PRETTY_LOGS === "1";
  return {
    trustProxy: trustInternalProxies(config.TRUST_PROXY_HOPS),
    logger: makeLogger(usePretty, config.LOG_LEVEL),
    logController: new LogController({ disableRequestLogging: !isProd }),
    pluginTimeout: 30000,
    requestTimeout: REQUEST_TIMEOUT_MS,
    // Schemas use type unions such as ["string", "null"] (fields the browser may send as null)
    ajv: { customOptions: { allowUnionTypes: true } },
  };
}

export async function buildApp(options: AppOptions = {}): Promise<FastifyInstance> {
  const config = loadConfig();
  const isProd = config.NODE_ENV === "production";

  const app = Fastify({ ...options, ...serverOptions(config) });

  await app.register(configPlugin, { config });
  // First: Fastify copies the error handler into a plugin's context when the plugin is
  // registered, so anything registered earlier would keep the default one, which sends
  // internal error messages (hostnames, driver errors) to the client
  await app.register((await import("./plugins/error-handling.plugin.js")).default);

  await app.register((await import("./plugins/otel.plugin.js")).default);
  await app.register((await import("./plugins/security-headers.plugin.js")).default);
  // Before every route: its hook applies to the routes registered after it
  await app.register((await import("./plugins/finite-numbers.plugin.js")).default);
  await app.register((await import("./plugins/rate-limit.plugin.js")).default);
  // After rate-limit: the docs routes get the default limit, the 404 handler the anonymous one
  await app.register((await import("./plugins/swagger.plugin.js")).default);
  await app.register((await import("./plugins/not-found.plugin.js")).default);
  // After swagger, so the docs list it; its routes opt out of the rate limit themselves
  await app.register((await import("./plugins/health.plugin.js")).default);

  await app.register((await import("./plugins/jwt.plugin.js")).default);
  await app.register((await import("./plugins/cookie.plugin.js")).default);
  await app.register((await import("./plugins/auth.plugin.js")).default);
  await app.register((await import("./plugins/clickhouse.plugin.js")).default);
  // Before analytics: its routes use the client, and their close hook runs before Redis closes
  await app.register((await import("./plugins/redis.plugin.js")).default);
  await app.register((await import("./plugins/analytics.plugin.js")).default);

  await app.register(AutoLoad, {
    dir: join(__dirname, "plugins"),
    ignorePattern:
      /^(error-handling|otel|health|security-headers|finite-numbers|rate-limit|jwt|auth|clickhouse|redis|analytics|cookie|swagger|not-found)\.plugin\.(js|mjs|cjs|ts|mts|cts)$/i,
    encapsulate: true,
  });

  if (!isProd || config.PRINT_ROUTES === "1") {
    await app.ready();
    app.log.info(`\n${app.printRoutes()}`);
  }

  return app;
}
