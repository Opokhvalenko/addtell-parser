import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from "fastify";
import { STATS_CACHE_MAX_KEYS } from "../../config/analytics.js";
import { clientKey, type LimitHook } from "../../plugins/rate-limit.plugin.js";
import { described, errorResponses } from "../../utils/api-docs.js";
import type { RedisCache } from "../../utils/redis-cache.js";
import { exportColumns, exportFileName, statsToCsv } from "./csv.js";
import { createLoadCache } from "./load-cache.js";
import { ClientShareExceededError, ReadBudgetExceededError } from "./read-budget.js";
import { isStatRowsFor, statsRedisKey, statsRedisPolicy } from "./redis-values.js";
import {
  STATS_NUMBER_FILTERS,
  StatsExportQuerySchema,
  type StatsExportQueryString,
  StatsQuerySchema,
  type StatsQueryString,
} from "./schemas.js";
import { isWorthKeeping, readFailureLevel, statsCacheKey } from "./service.js";
import { InvalidStatsQueryError, parseStatsQuery } from "./stats-query.js";
import { type StatsPage, toStatsPage } from "./stats-result.js";
import type { AnalyticsStore, StatsRequest } from "./store.js";
import type { StatRow } from "./types.js";

const STATS_UNAVAILABLE = "Stats are temporarily unavailable";
/** Excel reads a CSV as UTF-8 only with it; other readers skip it. */
const UTF8_BOM = "\uFEFF";
const ROW_LIMIT_HEADER = "x-row-limit-reached";
/** Fixed text: the answer never repeats the key that was sent. */
const UNKNOWN_KEY = "Unknown query parameter";
const BLANK_NUMBER = "cpmMin and cpmMax must be numbers";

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

/**
 * Refuses a query key the route's schema does not list, and a blank CPM bound. Runs before
 * validation: Ajv's `removeAdditional` deletes unknown keys, so a filter that is not applied
 * would look applied, and its coercion reads a blank number as 0.
 */
function knownKeysOnly(app: FastifyInstance, properties: object) {
  return async (req: FastifyRequest): Promise<void> => {
    const query: Record<string, unknown> =
      typeof req.query === "object" && req.query !== null ? { ...req.query } : {};
    if (!Object.keys(query).every((key) => Object.hasOwn(properties, key))) {
      throw app.httpErrors.badRequest(UNKNOWN_KEY);
    }
    const isBlank = (value: unknown) => typeof value === "string" && value.trim() === "";
    if (STATS_NUMBER_FILTERS.some((key) => isBlank(query[key]))) {
      throw app.httpErrors.badRequest(BLANK_NUMBER);
    }
  };
}

/** The reads of both stats routes: one cache, one loader, one error mapping. */
function createStatsReader(app: FastifyInstance, deps: StatsRouteDeps) {
  const { store, onTinybird, failureTtlMs, redis } = deps;
  const statsCache = createLoadCache<Awaited<ReturnType<AnalyticsStore["stats"]>>>({
    ttlMs: app.config.ANALYTICS_STATS_CACHE_MS,
    failureTtlMs,
    keepFailure: isWorthKeeping,
    maxKeys: STATS_CACHE_MAX_KEYS,
  });

  /** The store rows of one request; on Tinybird through Redis. `client` pays for the read. */
  function loadRows(query: StatsRequest, client: string): Promise<StatRow[]> {
    const readStore = () => store.stats(query, "stats", client);
    if (!redis) return readStore();
    return redis.cache.through(
      statsRedisKey(query),
      readStore,
      isStatRowsFor(query),
      undefined,
      statsRedisPolicy(query, redis.freshness),
    );
  }

  /**
   * The same through the memory cache, where equal queries share one load. The client that
   * started it pays; when that one is over its share, a client that only joined asks again, so
   * nobody is refused for another's reads.
   */
  async function cachedRows(query: StatsRequest, client: string): Promise<StatRow[]> {
    for (;;) {
      let isOwnLoad = false;
      try {
        return await statsCache.get(statsCacheKey(query), () => {
          isOwnLoad = true;
          return loadRows(query, client);
        });
      } catch (error) {
        if (isOwnLoad || !(error instanceof ClientShareExceededError)) throw error;
      }
    }
  }

  /** The old answer (rows) or a page with its totals. */
  async function readStats(raw: StatsQueryString, client: string): Promise<StatRow[] | StatsPage> {
    const query = parseStatsQuery(raw);
    const rows = await cachedRows(query, client);
    if (query.page === undefined) return rows;
    // A page past the end has no row to carry the totals: read them from the first page
    const totalsFrom =
      rows.length === 0 && query.page > 1
        ? await cachedRows({ ...query, page: 1, limit: 1 }, client)
        : rows;
    return toStatsPage({ ...query, page: query.page }, rows, totalsFrom);
  }

  /** The export's rows: never paged (its schema has no paging keys). */
  async function readExport(
    raw: StatsExportQueryString,
    client: string,
  ): Promise<{ query: StatsRequest; rows: StatRow[] }> {
    const query = parseStatsQuery(raw);
    return { query, rows: await cachedRows(query, client) };
  }

  /** Runs a stats read with every failure mapped to 400 / 503. */
  async function guarded<T>(log: FastifyBaseLogger, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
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

  return { readStats, readExport, guarded };
}

/** `/api/analytics/stats` and its CSV export. */
export function registerStatsRoutes(app: FastifyInstance, deps: StatsRouteDeps): void {
  const { hooks: statsHooks, tags: TAGS } = deps;
  const { readStats, readExport, guarded } = createStatsReader(app, deps);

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
          200: described(
            "Rows: the group keys, then the metrics (a metric may be null). With page or " +
              "pageSize: { rows, page, pageSize, totalRows, totals }",
          ),
          ...errorResponses(400, 401, 429, 503),
        },
      },
      preValidation: knownKeysOnly(app, StatsQuerySchema.properties),
      ...statsHooks,
    },
    async (req) => guarded(req.log, () => readStats(req.query, clientKey(req))),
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
      preValidation: knownKeysOnly(app, StatsExportQuerySchema.properties),
      ...statsHooks,
    },
    async (req, reply) => {
      // `format` has one value today (the schema refuses others); `parseStatsQuery` ignores it
      const { query, rows } = await guarded(req.log, () => readExport(req.query, clientKey(req)));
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
