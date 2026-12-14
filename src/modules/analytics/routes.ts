import type { FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { analyticsEventTtl, ensureTtlIndex } from "../../utils/mongo-ttl.js";
import {
  EVENTS_BODY_LIMIT_BYTES,
  EventsBodySchema,
  type IncomingEvent,
  StatsQuerySchema,
  type StatsQueryString,
  SUMMARY_WINDOW_DAYS,
  SummaryResponseSchema,
} from "./schemas.js";
import {
  createDropLog,
  createIngestBudget,
  createReporter,
  createSummaryCache,
  InvalidStatsQueryError,
  isAnalyticsEvent,
  parseStatsQuery,
  summaryStatsRequest,
  toAudienceSummary,
  toRow,
} from "./service.js";
import { type AnalyticsStore, clickhouseStore, mongoStore } from "./store.js";

/**
 * Per client IP. The frontend flushes up to 50 events every 1.5 s (40 requests/min per tab), but
 * a full queue is sent at once, retries count again, and several tabs share one address; a
 * beacon on page hide cannot see a 429, so those events would be lost. 120 = three tabs.
 */
const EVENTS_RATE_LIMIT = { max: 120, timeWindow: "1 minute" };
/** Per client IP. The cache, not this limit, bounds the database load. */
const SUMMARY_RATE_LIMIT = { max: 60, timeWindow: "1 minute" };

function pickStore(app: FastifyInstance): AnalyticsStore {
  if (app.config.ANALYTICS_STORE === "clickhouse") {
    if (app.clickhouse) return clickhouseStore(app, app.clickhouse);
    app.log.warn("ANALYTICS_STORE=clickhouse but no ClickHouse client, using MongoDB");
  }
  return mongoStore(app);
}

export default fp(
  async function analyticsRoutes(app: FastifyInstance) {
    const store = pickStore(app);
    const reporter = createReporter(app, store, {
      batchSize: app.config.ANALYTICS_BATCH_SIZE,
      flushMs: app.config.ANALYTICS_FLUSH_MS,
    });
    app.addHook("onClose", async () => reporter.flush());
    const recordDropped = createDropLog(app);
    const budget = createIngestBudget({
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

    app.get("/api/analytics/health", { config: { public: true, rateLimit: false } }, async () => ({
      status: "ok",
    }));

    // Signed-in users only: aggregated over the whole site (the public demo dashboard). Ingest is
    // public and unsigned, so these are demo-traffic numbers, not audited ones
    app.get<{ Querystring: StatsQueryString }>(
      "/api/analytics/stats",
      { schema: { querystring: StatsQuerySchema } },
      async (req) => {
        try {
          return await store.stats(parseStatsQuery(req.query));
        } catch (error) {
          if (error instanceof InvalidStatsQueryError)
            throw app.httpErrors.badRequest(error.message);
          throw error;
        }
      },
    );

    const audienceSummary = createSummaryCache(
      async (window) => toAudienceSummary(await store.stats(summaryStatsRequest(window)), window),
      { ttlMs: app.config.ANALYTICS_SUMMARY_CACHE_MS },
    );

    // Public: totals of the last SUMMARY_WINDOW_DAYS days for the Advertise page (no per-visitor
    // data). Built from the public ingest, so the page labels them demo traffic
    app.get(
      "/api/analytics/summary",
      {
        config: { public: true, rateLimit: SUMMARY_RATE_LIMIT },
        schema: {
          summary: `Site-wide audience totals, last ${SUMMARY_WINDOW_DAYS} days`,
          tags: ["analytics"],
          response: { 200: SummaryResponseSchema },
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
          app.log.error({ err }, "analytics: summary failed");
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
        schema: { body: EventsBodySchema },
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
