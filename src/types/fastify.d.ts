import type { ClickHouseClient } from "@clickhouse/client";
import type { PrismaClient } from "@prisma/client";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import type { Counter, Registry } from "prom-client";
import type { Config } from "../config/schema";
import type { ReadBudget } from "../modules/analytics/read-budget";
import type { createReporter } from "../modules/analytics/service";
import type { WriteHealth } from "../modules/analytics/write-health";
import type { FeedRefresher } from "../modules/feed/feedRefresh.js";
import type { SafeFetchOptions } from "../utils/safe-fetch.js";

declare module "fastify" {
  interface FastifyInstance {
    config: Config;
    clickhouse?: ClickHouseClient;
    /** Set only when `REDIS_URL` is set (`plugins/redis.plugin.ts`); used by the analytics reads. */
    redis: Redis | null;
    analyticsReporter: ReturnType<typeof createReporter>;
    /** Only on `ANALYTICS_STORE=tinybird`: `/health` reads it instead of calling Tinybird. */
    analyticsWriteHealth?: WriteHealth;
    /** `failed`: a TTL index could not be made at this start; `/health` shows it as `checks.ttl`. */
    ttlIndexes: { failed: boolean };
    /** Only on `ANALYTICS_STORE=tinybird`: today's counted reads, for `/metrics`. */
    analyticsReadBudget?: ReadBudget;
    metrics?: {
      register: Registry;
      ingestCounter: Counter<string>;
      droppedCounter: Counter<string>;
      impressionSkipCounter: Counter<string>;
    };
    prisma: PrismaClient;
    feedRefresher: FeedRefresher;
    /** Options for the article fetch; only tests change them (see `feed.plugin.ts`). */
    articleFetchOptions: Omit<SafeFetchOptions, "accept">;

    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

    httpErrors: {
      badRequest: (message: string) => Error;
      unauthorized: (message?: string) => Error;
      forbidden: (message?: string) => Error;
      notFound: (message?: string) => Error;
      conflict: (message?: string) => Error;
      payloadTooLarge: (message?: string) => Error;
      badGateway: (message: string) => Error;
      serviceUnavailable: (message?: string) => Error;
      internalServerError: (message?: string) => Error;
    };
  }

  interface FastifyContextConfig {
    public?: boolean;
  }

  interface FastifyRequest {
    cookies: Record<string, string | undefined>;
    uid?: string;
  }
}
