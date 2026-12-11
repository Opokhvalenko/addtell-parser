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
 * Fastify's request log fields plus `clientIp`: through the site `remoteAddress` is a Vercel
 * address shared by all visitors, `clientIp` is the one rate limits count (`client-ip.ts`).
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
 * Render's load balancer reaches the app from its private network and appends the address it
 * received the request from to X-Forwarded-For (for requests made through the site's Vercel
 * rewrite, that is Vercel's address). Only private peers are trusted, and only for `hops` hops:
 * `true` would trust every entry (clients pick their own IP and rate-limit key), and since
 * Fastify 5.12 a plain hop count trusts nobody, which puts every visitor behind the proxy into
 * one shared rate-limit bucket. The visitor behind Vercel is found in `utils/client-ip.ts`:
 * this callback sees addresses only, not the header that proves a hop is our Vercel project.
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
