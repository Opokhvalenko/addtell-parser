import { once } from "node:events";
import { createRequire } from "node:module";
import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import type { Redis as RedisClient, RedisOptions } from "ioredis";
import { parseRedisUrl, type RedisTarget } from "../config/redis.js";
import { createLogGate } from "../utils/log-gate.js";
import { redisErrorCode } from "../utils/redis-cache.js";
import { withTimeout } from "../utils/with-timeout.js";

// Loaded with `require` on purpose: the OpenTelemetry SDK patches ioredis only when it is
// required. An ESM `import` gets no Redis spans (probe of 16.12, plan feat__redis-cache step 1)
const require = createRequire(import.meta.url);
const { Redis } = require("ioredis") as typeof import("ioredis");

/** A connect attempt that takes longer fails and is retried later. */
export const REDIS_CONNECT_TIMEOUT_MS = 2_000;
/** A command without a reply after this rejects: the caller then asks the store instead. */
export const REDIS_COMMAND_TIMEOUT_MS = 300;
/** How long the start waits for the first connection; after it the app starts without Redis. */
export const REDIS_BOOT_WAIT_MS = 1_500;
/** How long `close()` waits for QUIT before it drops the connection. */
export const REDIS_QUIT_TIMEOUT_MS = 1_000;
/**
 * After disconnect(), how long the client lets the server close the socket before destroying it
 * (ioredis' `disconnectTimeout`; a server that never answers would keep it open).
 */
export const REDIS_DISCONNECT_TIMEOUT_MS = 500;
/** Longest pause between reconnect attempts. */
export const REDIS_MAX_RETRY_DELAY_MS = 30_000;
const RETRY_STEP_MS = 500;
/** Connection errors are logged at most this often. */
export const REDIS_ERROR_LOG_INTERVAL_MS = 60_000;

/**
 * `replyMapping` is left out: ioredis declares it twice with different types, which clash under
 * `exactOptionalPropertyTypes`, and the default suits us.
 */
type ClientOptions = Omit<RedisOptions, "replyMapping">;

/**
 * The client's options. Commands fail fast instead of waiting: no offline queue, so a command
 * while not connected rejects at once, and a command timeout. RESP2 with no client info, so a
 * connect costs one AUTH instead of HELLO and two CLIENT SETINFO (Upstash counts commands).
 */
export function redisOptions(target: RedisTarget): ClientOptions {
  return {
    host: target.host,
    port: target.port,
    ...(target.username !== undefined && { username: target.username }),
    ...(target.password !== undefined && { password: target.password }),
    // Default certificate checks; never `rejectUnauthorized: false`
    ...(target.tls && { tls: {} }),
    protocol: 2,
    disableClientInfo: true,
    enableOfflineQueue: false,
    // No INFO on every connect: one command less, and nothing here needs it
    enableReadyCheck: false,
    // Redundant with the offline queue off; kept so a command is never retried behind our back
    maxRetriesPerRequest: 0,
    connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
    commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
    disconnectTimeout: REDIS_DISCONNECT_TIMEOUT_MS,
    retryStrategy: (times: number) => Math.min(times * RETRY_STEP_MS, REDIS_MAX_RETRY_DELAY_MS),
  };
}

/**
 * Resolves when the client has ended (its socket closed), or after `ms`. QUIT and disconnect()
 * return before that; a socket still open keeps the process alive after `close()`.
 */
function ended(client: RedisClient, ms: number): Promise<void> {
  if (client.status === "end") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      client.removeListener("end", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    client.once("end", done);
  });
}

export type RedisPluginOptions = { now?: () => number };

/**
 * One Redis client when `REDIS_URL` is set, else `app.redis = null` and nothing is opened.
 * Redis is optional: a Redis that is down or slow never stops the start or a request.
 */
const redisPlugin: FastifyPluginAsync<RedisPluginOptions> = async (app, opts) => {
  const target = parseRedisUrl(app.config.REDIS_URL);
  if (!target) {
    app.decorate("redis", null);
    return;
  }

  const client: RedisClient = new Redis(redisOptions(target));
  const mayLog = createLogGate(REDIS_ERROR_LOG_INTERVAL_MS, opts.now);
  client.on("error", (err: unknown) => {
    if (mayLog()) app.log.warn({ code: redisErrorCode(err) }, "[redis] connection error");
  });
  app.decorate("redis", client);

  app.addHook("onReady", async () => {
    if (client.status === "ready") return;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), REDIS_BOOT_WAIT_MS);
    try {
      // `once` removes its listener when aborted, so repeated builds leave none behind
      await once(client, "ready", { signal: abort.signal });
    } catch {
      app.log.info("[redis] not ready at start; analytics read the store until it connects");
    } finally {
      clearTimeout(timer);
    }
  });

  // Hooks of plugins registered later (the analytics routes wait for their Redis writes there)
  // run first; then the connection is closed
  app.addHook("onClose", async () => {
    // A margin over the two limits: the socket is destroyed at the latest when both have passed
    const end = ended(client, REDIS_QUIT_TIMEOUT_MS + 2 * REDIS_DISCONNECT_TIMEOUT_MS);
    try {
      await withTimeout(client.quit(), REDIS_QUIT_TIMEOUT_MS);
    } catch {
      // Not connected (the QUIT is refused at once) or no reply in time: drop the connection
      client.disconnect();
    }
    await end;
  });
};

export default fp(redisPlugin, { name: "redis" });
