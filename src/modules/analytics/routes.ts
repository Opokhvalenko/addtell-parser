import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import {
  STATS_CACHE_MAX_KEYS,
  TINYBIRD_FAILURE_CACHE_MS,
  TINYBIRD_MIN_SUMMARY_CACHE_MS,
} from "../../config/analytics.js";
import { type LimitHook, limitOrThrow } from "../../plugins/rate-limit.plugin.js";
import { described, errorResponses, noContent } from "../../utils/api-docs.js";
import { analyticsEventTtl, ensureTtlIndex } from "../../utils/mongo-ttl.js";
import { createRedisCache, createRedisGuard } from "../../utils/redis-cache.js";
import { createWriteBudget } from "../../utils/write-budget.js";
import { exportColumns, exportFileName, statsToCsv } from "./csv.js";
import { createLoadCache } from "./load-cache.js";
import { createReadBudget, type ReadBudget, ReadBudgetExceededError } from "./read-budget.js";
import {
  isStatRowsFor,
  isSummaryFor,
  openFreshnessMs,
  redisNamespace,
  statsRedisKey,
  statsRedisPolicy,
} from "./redis-values.js";
import {
  EVENTS_BODY_LIMIT_BYTES,
  EventsBodySchema,
  type IncomingEvent,
  StatsExportQuerySchema,
  type StatsExportQueryString,
  StatsQuerySchema,
  type StatsQueryString,
  SUMMARY_WINDOW_DAYS,
  SummaryResponseSchema,
} from "./schemas.js";
import type { SummaryWindow } from "./service.js";
import {
  type AudienceSummary,
  createDropLog,
  createReporter,
  createSummaryCache,
  InvalidStatsQueryError,
  isAnalyticsEvent,
  isWorthKeeping,
  parseStatsQuery,
  readFailureLevel,
  statsCacheKey,
  summaryStatsRequest,
  toAudienceSummary,
  toRow,
} from "./service.js";
import {
  type AnalyticsStore,
  clickhouseStore,
  mongoStore,
  type StatsRequest,
  tinybirdStore,
} from "./store.js";
import type { StatRow } from "./types.js";
import { createWriteHealth } from "./write-health.js";

/**
 * Per client IP. The frontend flushes up to 50 events every 1.5 s (40 requests/min per tab), but
 * a full queue is sent at once, retries count again, and several tabs share one address; a
 * beacon on page hide cannot see a 429, so those events would be lost. 120 = three tabs.
 */
const RATE_WINDOW = "1 minute";
const TAGS = ["analytics"];
const STATS_UNAVAILABLE = "Stats are temporarily unavailable";
const EVENTS_RATE_LIMIT = { max: 120, timeWindow: RATE_WINDOW };
/** Per client IP. The cache, not this limit, bounds the database load. */
const SUMMARY_RATE_LIMIT = { max: 60, timeWindow: RATE_WINDOW };
/**
 * How long Redis keeps a summary: its key is per UTC day, so it is gone the day after. Longer
 * than the freshness on purpose: a kept summary of the day is the fallback after a restart.
 */
const REDIS_SUMMARY_KEEP_MS = 26 * 60 * 60_000;
/** Excel reads a CSV as UTF-8 only with it; other readers skip it. */
const UTF8_BOM = "\uFEFF";
const ROW_LIMIT_HEADER = "x-row-limit-reached";

/**
 * Per client, for `/stats` and the export together (Tinybird: each read is counted). Its own
 * store, keyed like every limit (`clientKey` of the global plugin).
 */
function sharedStatsLimit(app: FastifyInstance): LimitHook {
  const check = app.createRateLimit({
    max: app.config.ANALYTICS_STATS_RATE_LIMIT_MAX,
    timeWindow: RATE_WINDOW,
  });
  return limitOrThrow(app, check, "Too many stats requests, try again later");
}

/** The start-up check (`checkAnalyticsConfig`) has already refused a blank token. */
function requiredToken(name: string, value: string | undefined): string {
  if (!value?.trim()) throw new Error(`${name} is required when ANALYTICS_STORE=tinybird`);
  return value;
}

type PickedStore = { store: AnalyticsStore; readBudget?: ReadBudget };

/** Tinybird never falls back to MongoDB: a missing setting stops the start instead. */
export function pickStore(app: FastifyInstance): PickedStore {
  const { config } = app;
  if (config.ANALYTICS_STORE === "tinybird") {
    const budget = createReadBudget({
      summary: config.TINYBIRD_DAILY_SUMMARY_READS,
      stats: config.TINYBIRD_DAILY_STATS_READS,
    });
    const store = tinybirdStore(
      {
        apiUrl: config.TINYBIRD_API_URL,
        sqlUrl: config.TINYBIRD_SQL_URL,
        datasource: config.TINYBIRD_DATASOURCE,
        appendToken: requiredToken("TINYBIRD_APPEND_TOKEN", config.TINYBIRD_APPEND_TOKEN),
        readToken: requiredToken("TINYBIRD_READ_TOKEN", config.TINYBIRD_READ_TOKEN),
      },
      budget,
    );
    return { store, readBudget: budget };
  }
  if (config.ANALYTICS_STORE === "clickhouse") {
    if (app.clickhouse) return { store: clickhouseStore(app, app.clickhouse) };
    app.log.warn("ANALYTICS_STORE=clickhouse but no ClickHouse client, using MongoDB");
  }
  return { store: mongoStore(app) };
}

/**
 * The Redis caches of the analytics reads, or undefined: only on Tinybird (the only store with a
 * read limit to save; elsewhere Redis would add latency and keys for nothing), only with a Redis
 * client and only with a freshness above 0. One guard for both, so the daily cap is per process.
 * Their pending writes are awaited on close, before the Redis plugin closes the connection.
 */
function createRedisCaches(app: FastifyInstance, store: AnalyticsStore, onTinybird: boolean) {
  const client = app.redis;
  const freshMs = app.config.REDIS_CACHE_FRESH_MS;
  if (!onTinybird || !client || freshMs <= 0) return undefined;
  const guard = createRedisGuard({
    onCapReached: () =>
      app.log.warn(
        "[redis] daily command cap reached, analytics read the store until midnight UTC",
      ),
  });
  const common = { client, freshMs, guard, log: app.log };
  const caches = {
    stats: createRedisCache<StatRow[]>({
      ...common,
      namespace: redisNamespace(app.config.NODE_ENV, store.name, "stats"),
      keepMs: freshMs,
    }),
    summary: createRedisCache<AudienceSummary>({
      ...common,
      namespace: redisNamespace(app.config.NODE_ENV, store.name, "summary"),
      keepMs: Math.max(REDIS_SUMMARY_KEEP_MS, freshMs),
    }),
  };
  app.addHook("onClose", async () => {
    await Promise.all([caches.stats.settled(), caches.summary.settled()]);
  });
  return { ...caches, statsFreshness: { freshMs, openFreshMs: openFreshnessMs(freshMs) } };
}

export default fp(
  async function analyticsRoutes(app: FastifyInstance) {
    const { store, readBudget } = pickStore(app);
    const writeHealth = store.name === "tinybird" ? createWriteHealth() : undefined;
    const reporter = createReporter(app, store, {
      batchSize: app.config.ANALYTICS_BATCH_SIZE,
      flushMs: app.config.ANALYTICS_FLUSH_MS,
      ...(writeHealth && { onWrite: (ok: boolean) => writeHealth.record(ok) }),
    });
    if (writeHealth) app.decorate("analyticsWriteHealth", writeHealth);
    if (readBudget) app.decorate("analyticsReadBudget", readBudget);
    app.addHook("onClose", async () => reporter.flush());
    const recordDropped = createDropLog(app);
    const budget = createWriteBudget({
      perMinute: app.config.ANALYTICS_GLOBAL_EVENTS_PER_MINUTE,
      maxStored: app.config.ANALYTICS_MAX_STORED_EVENTS,
      countStored: store.countStored?.bind(store),
      onCountError: (err) =>
        app.log.error({ err }, "analytics: could not count stored events, ingest paused"),
    });

    if (store.name === "mongo") {
      app.addHook("onReady", async () => {
        const spec = analyticsEventTtl(app.config);
        try {
          const outcome = await ensureTtlIndex(app.prisma, spec);
          const fields = { collection: spec.collection, expireAfterSeconds: spec.seconds };
          if (outcome.action === "rebuilt") {
            // Between the drop and the create the collection had no expiry: say so loudly
            app.log.warn(
              { ...fields, err: outcome.reason },
              "analytics: collMod refused, TTL index rebuilt",
            );
          } else {
            app.log.info({ ...fields, action: outcome.action }, "analytics: TTL index ensured");
          }
        } catch (err) {
          app.log.error({ err }, "analytics: could not ensure the TTL index");
        }
      });
    }
    app.log.info({ store: store.name }, "analytics store");
    const onTinybird = store.name === "tinybird";
    // Only a counted store keeps failures: on MongoDB/ClickHouse the next request tries again
    const failureTtlMs = onTinybird ? TINYBIRD_FAILURE_CACHE_MS : 0;
    const statsCache = createLoadCache<Awaited<ReturnType<AnalyticsStore["stats"]>>>({
      ttlMs: app.config.ANALYTICS_STATS_CACHE_MS,
      failureTtlMs,
      keepFailure: isWorthKeeping,
      maxKeys: STATS_CACHE_MAX_KEYS,
    });
    const redisCaches = createRedisCaches(app, store, onTinybird);
    // Each Tinybird read counts against the daily limit: one per client per few seconds at most.
    // One limiter for `/stats` and the export together: a route's own `config.rateLimit` gets
    // its own counter, so two routes would double a client's reads. It replaces the global
    // limit there (as the per-route limit did), so stats calls do not spend the shared bucket
    const statsHooks = onTinybird
      ? { onRequest: sharedStatsLimit(app), config: { rateLimit: false as const } }
      : {};

    /** The rows of a stats query: validated, cached, and every failure mapped to 400 / 503. */
    async function loadStats(
      raw: StatsQueryString,
      log: FastifyBaseLogger,
    ): Promise<{ query: StatsRequest; rows: StatRow[] }> {
      try {
        const query = parseStatsQuery(raw);
        const loadRows = () => store.stats(query, "stats");
        const rows = await statsCache.get(statsCacheKey(query), () =>
          redisCaches
            ? redisCaches.stats.through(
                statsRedisKey(query),
                loadRows,
                isStatRowsFor(query),
                undefined,
                statsRedisPolicy(query, redisCaches.statsFreshness),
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

    const loadSummary = async (window: SummaryWindow) =>
      toAudienceSummary(await store.stats(summaryStatsRequest(window), "summary"), window);
    // What the last Redis read found for a day before the store was asked: the fallback serves
    // it, so a failed load costs one GET, not a second one for the same key
    let keptInRedis: { day: string; value: AudienceSummary | undefined } | undefined;
    const audienceSummary = createSummaryCache(
      (window) =>
        redisCaches
          ? redisCaches.summary.through(
              window.toDay,
              () => loadSummary(window),
              isSummaryFor(window),
              (kept) => {
                keptInRedis = { day: window.toDay, value: kept };
              },
            )
          : loadSummary(window),
      {
        ttlMs: onTinybird
          ? Math.max(app.config.ANALYTICS_SUMMARY_CACHE_MS, TINYBIRD_MIN_SUMMARY_CACHE_MS)
          : app.config.ANALYTICS_SUMMARY_CACHE_MS,
        failureTtlMs,
        keepFailure: isWorthKeeping,
        onStaleServed: (err) =>
          app.log.warn({ err }, "analytics: summary failed, serving today's last good one"),
        ...(redisCaches && {
          fallback: async (window: SummaryWindow) =>
            keptInRedis?.day === window.toDay ? keptInRedis.value : undefined,
        }),
      },
    );

    // Public: totals of the last SUMMARY_WINDOW_DAYS days for the Advertise page (no per-visitor
    // data). Built from the public ingest, so the page labels them demo traffic
    app.get(
      "/api/analytics/summary",
      {
        config: { public: true, rateLimit: SUMMARY_RATE_LIMIT },
        schema: {
          summary: `Site-wide audience totals, last ${SUMMARY_WINDOW_DAYS} days`,
          tags: TAGS,
          response: { 200: SummaryResponseSchema, ...errorResponses(400, 429, 503) },
        },
      },
      async (req) => {
        // Fastify strips unknown properties instead of rejecting them: check by hand
        if (Object.keys(req.query ?? {}).length > 0) {
          throw app.httpErrors.badRequest("This route takes no query parameters");
        }
        try {
          return await audienceSummary();
        } catch (err) {
          app.log[readFailureLevel(err, "error")]({ err }, "analytics: summary failed");
          throw app.httpErrors.serviceUnavailable("Summary unavailable");
        }
      },
    );

    // Public: called by publisher pages (Prebid events, sendBeacon on unload). Always 204 once the
    // body is valid: dropped events are not an error the page could fix, and the frontend
    // retries a 429, which would only add traffic during a flood
    app.post<{ Body: IncomingEvent[] }>(
      "/api/analytics/events",
      {
        config: { public: true, rateLimit: EVENTS_RATE_LIMIT },
        bodyLimit: EVENTS_BODY_LIMIT_BYTES,
        schema: {
          summary: "Record page and ad events (publisher pages)",
          tags: TAGS,
          body: EventsBodySchema,
          response: {
            204: noContent("Accepted; events over the budget are dropped, not refused"),
            ...errorResponses(400, 413, 429),
          },
        },
      },
      async (req, reply) => {
        const known = req.body.filter((e) => isAnalyticsEvent(e.event));
        recordDropped("unknown_event", req.body.length - known.length);
        if (known.length > 0) {
          const { accepted, dropped, reason } = await budget.take(known.length);
          if (reason) recordDropped(reason, dropped);
          const now = new Date();
          reporter.enqueue(known.slice(0, accepted).map((e) => toRow(e, now)));
        }
        return reply.code(204).send();
      },
    );

    app.decorate("analyticsReporter", reporter);
  },
  { name: "analytics-routes" },
);
