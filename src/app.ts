import "./telemetry/index.js";

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import AutoLoad from "@fastify/autoload";
import Fastify, {
  type FastifyInstance,
  type FastifyRequest,
  type FastifyServerOptions,
} from "fastify";
import configPlugin from "./config/index.js";
import { EDGE_SECRET_HEADER } from "./utils/client-ip.js";
import { forwardedShape } from "./utils/forwarded-shape.js";
import { isPublicAddress } from "./utils/safe-fetch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
export type AppOptions = Partial<FastifyServerOptions>;
const DEFAULT_TRUST_PROXY_HOPS = 1;

/**
 * Fastify's request log fields plus `clientIp`: `remoteAddress` is Render's internal hop, the
 * same for every request; `clientIp` is the address rate limits count (`client-ip.ts`).
 * `forwardedShape` shows the forwarding headers as address classes, never addresses.
 */
function serializeRequest(request: FastifyRequest): Record<string, string | number> {
  // The type says a socket is always there; Fastify's own serializer still guards it
  const port = request.socket?.remotePort;
  const version = request.headers["accept-version"];
  return {
    method: request.method,
    url: request.url,
    ...(typeof version === "string" ? { version } : {}),
    host: request.host,
    remoteAddress: request.ip,
    ...(port === undefined ? {} : { remotePort: port }),
    clientIp: request.clientIp,
    forwardedShape: forwardedShape(request),
  };
}

/** No log line ever carries the edge secret, even one that logs request headers on purpose. */
const LOG_REDACT_PATHS = [`headers["${EDGE_SECRET_HEADER}"]`, `*.headers["${EDGE_SECRET_HEADER}"]`];

export function makeLogger(usePretty: boolean) {
  const level = process.env.LOG_LEVEL ?? "info";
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

export async function buildApp(options: AppOptions = {}): Promise<FastifyInstance> {
  const isProd = process.env.NODE_ENV === "production";
  const usePretty = !isProd || process.env.PRETTY_LOGS === "1";

  const app = Fastify({
    ...options,
    trustProxy: trustInternalProxies(
      Number(process.env.TRUST_PROXY_HOPS ?? DEFAULT_TRUST_PROXY_HOPS),
    ),
    logger: makeLogger(usePretty),
    disableRequestLogging: !isProd,
    pluginTimeout: 30000,
    // Schemas use type unions such as ["string", "null"] (fields the browser may send as null)
    ajv: { customOptions: { allowUnionTypes: true } },
  });

  await app.register(configPlugin);
  // First: Fastify copies the error handler into a plugin's context when the plugin is
  // registered, so anything registered earlier would keep the default one, which sends
  // internal error messages (hostnames, driver errors) to the client
  await app.register((await import("./plugins/error-handling.plugin.js")).default);

  await app.register((await import("./plugins/swagger.plugin.js")).default);

  await app.register((await import("./plugins/otel.plugin.js")).default);
  await app.register((await import("./plugins/health.plugin.js")).default);
  await app.register((await import("./plugins/security-headers.plugin.js")).default);
  await app.register((await import("./plugins/rate-limit.plugin.js")).default);

  await app.register((await import("./plugins/jwt.plugin.js")).default);
  await app.register((await import("./plugins/cookie.plugin.js")).default);
  await app.register((await import("./plugins/auth.plugin.js")).default);
  await app.register((await import("./plugins/clickhouse.plugin.js")).default);
  await app.register((await import("./plugins/analytics.plugin.js")).default);

  await app.register(AutoLoad, {
    dir: join(__dirname, "plugins"),
    ignorePattern:
      /^(error-handling|otel|health|security-headers|rate-limit|jwt|auth|clickhouse|analytics|cookie|swagger)\.plugin\.(js|mjs|cjs|ts|mts|cts)$/i,
    encapsulate: true,
  });

  if (!isProd || process.env.PRINT_ROUTES === "1") {
    await app.ready();
    app.log.info(`\n${app.printRoutes()}`);
  }

  return app;
}
