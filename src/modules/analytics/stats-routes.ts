import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from "fastify";
import { STATS_CACHE_MAX_KEYS } from "../../config/analytics.js";
import type { LimitHook } from "../../plugins/rate-limit.plugin.js";
import { described, errorResponses } from "../../utils/api-docs.js";
import type { RedisCache } from "../../utils/redis-cache.js";
import { exportColumns, exportFileName, statsToCsv } from "./csv.js";
import { createLoadCache } from "./load-cache.js";
import { ReadBudgetExceededError } from "./read-budget.js";
import { isStatRowsFor, statsRedisKey, statsRedisPolicy } from "./redis-values.js";
import {
  StatsExportQuerySchema,
  type StatsExportQueryString,
  StatsQuerySchema,
  type StatsQueryString,
} from "./schemas.js";
import { isWorthKeeping, readFailureLevel, statsCacheKey } from "./service.js";
import { InvalidStatsQueryError, parseStatsQuery } from "./stats-query.js";
import type { AnalyticsStore, StatsRequest } from "./store.js";
import type { StatRow } from "./types.js";

const STATS_UNAVAILABLE = "Stats are temporarily unavailable";
/** Excel reads a CSV as UTF-8 only with it; other readers skip it. */
const UTF8_BOM = "\uFEFF";
const ROW_LIMIT_HEADER = "x-row-limit-reached";
/** Fixed text: the answer never repeats the key that was sent. */
const UNKNOWN_KEY = "Unknown query parameter";

export type StatsRouteDeps = {
  store: AnalyticsStore;
  onTinybird: boolean;
  failureTtlMs: number;
  /** The shared per-client limit on Tinybird; empty elsewhere. */
  hooks: { onRequest?: LimitHook; config?: { rateLimit: false } };
  tags: string[];
  /** Only on Tinybird with Redis (see `createRedisCaches` in `routes.ts`). */
  redis?: {
    cache: RedisCache<StatRow[]>;
    freshness: { freshMs: number; openFreshMs: number };
  };
};

/** `/api/analytics/stats` and its CSV export: one cache, one loader. */
export function registerStatsRoutes(app: FastifyInstance, deps: StatsRouteDeps): void {
  const { store, onTinybird, failureTtlMs, hooks: statsHooks, tags: TAGS, redis } = deps;
  const statsCache = createLoadCache<Awaited<ReturnType<AnalyticsStore["stats"]>>>({
    ttlMs: app.config.ANALYTICS_STATS_CACHE_MS,
    failureTtlMs,
    keepFailure: isWorthKeeping,
    maxKeys: STATS_CACHE_MAX_KEYS,
  });
  /**
   * Refuses a query key the route's schema does not list. Runs before validation: Ajv's
   * `removeAdditional` deletes unknown keys, so a filter that is not applied would look applied.
   */
  const knownKeysOnly =
    (properties: object) =>
    async (req: FastifyRequest): Promise<void> => {
      const keys =
        typeof req.query === "object" && req.query !== null ? Object.keys(req.query) : [];
      if (!keys.every((key) => Object.hasOwn(properties, key))) {
        throw app.httpErrors.badRequest(UNKNOWN_KEY);
      }
    };

  /** The rows of a stats query: validated, cached, and every failure mapped to 400 / 503. */
  async function loadStats(
    raw: StatsQueryString,
    log: FastifyBaseLogger,
  ): Promise<{ query: StatsRequest; rows: StatRow[] }> {
    try {
      const query = parseStatsQuery(raw);
      const loadRows = () => store.stats(query, "stats");
      const rows = await statsCache.get(statsCacheKey(query), () =>
        redis
          ? redis.cache.through(
              statsRedisKey(query),
              loadRows,
              isStatRowsFor(query),
              undefined,
              statsRedisPolicy(query, redis.freshness),
            )
          : loadRows(),
      );
      return { query, rows };
    } catch (error) {
      if (error instanceof InvalidStatsQueryError) throw app.httpErrors.badRequest(error.message);
      // On Tinybird a failed read is an outage or a spent budget, not a bug: 503, reason logged
      if (error instanceof ReadBudgetExceededError || onTinybird) {
        log[readFailureLevel(error, "warn")]({ err: error }, "analytics: stats unavailable");
        throw app.httpErrors.serviceUnavailable(STATS_UNAVAILABLE);
      }
      throw error;
    }
  }

  // Signed-in users only: aggregated over the whole site (the public demo dashboard). Ingest is
  // public and unsigned, so these are demo-traffic numbers, not audited ones. No HEAD: it would
  // run the same read, and on Tinybird each read is counted
  app.get<{ Querystring: StatsQueryString }>(
    "/api/analytics/stats",
    {
      exposeHeadRoute: false,
      schema: {
        summary: "Site-wide stats grouped and filtered by the query",
        tags: TAGS,
        querystring: StatsQuerySchema,
        response: {
          200: described("Rows: the group keys, then the metrics (a metric may be null)"),
          ...errorResponses(400, 401, 429, 503),
        },
      },
      preValidation: knownKeysOnly(StatsQuerySchema.properties),
      ...statsHooks,
    },
    async (req) => (await loadStats(req.query, req.log)).rows,
  );

  // The same query as a CSV file. Same cache key as `/stats`, so exporting what is on screen
  // costs no extra read. Headers are set only once the rows are there: an error stays JSON
  app.get<{ Querystring: StatsExportQueryString }>(
    "/api/analytics/stats/export",
    {
      exposeHeadRoute: false,
      schema: {
        summary: "Stats of a query as a CSV file",
        tags: TAGS,
        querystring: StatsExportQuerySchema,
        response: {
          200: {
            description: "CSV with a UTF-8 BOM; header = group keys, then metrics",
            content: { "text/csv": { schema: { type: "string" } } },
          },
          ...errorResponses(400, 401, 429, 503),
        },
      },
      preValidation: knownKeysOnly(StatsExportQuerySchema.properties),
      ...statsHooks,
    },
    async (req, reply) => {
      // `format` has one value today (the schema refuses others); `parseStatsQuery` ignores it
      const { query, rows } = await loadStats(req.query, req.log);
      const body = UTF8_BOM + statsToCsv(rows, exportColumns(query));
      return (
        reply
          .header("content-type", "text/csv; charset=utf-8")
          .header("content-disposition", `attachment; filename="${exportFileName(query)}"`)
          // a full page (`limit` rows): the query may have more rows than the file holds
          .header(ROW_LIMIT_HEADER, String(rows.length >= query.limit))
          .send(body)
      );
    },
  );
}
