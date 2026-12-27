import { createHash, timingSafeEqual } from "node:crypto";
import fp from "fastify-plugin";
import client from "prom-client";
import { READ_SHARES } from "../modules/analytics/read-budget.js";
import { methodLabel, routeLabel } from "../telemetry/labels.js";

declare module "fastify" {
  interface FastifyInstance {
    metrics?: {
      register: client.Registry;
      ingestCounter: client.Counter<string>;
      droppedCounter: client.Counter<string>;
      impressionSkipCounter: client.Counter<string>;
    };
  }
}

const METRICS_ROUTE = "/metrics";
/** Per client IP; a scraper reads every 15–60 s. Bounds guessing the token too. */
const METRICS_RATE_LIMIT = { max: 30, timeWindow: "1 minute" };
/** Seconds: from a cached read to a slow database call. */
const DURATION_BUCKETS = [0.005, 0.025, 0.1, 0.5, 1, 5];
const MS_PER_SECOND = 1000;
/** `Bearer <token>`: scheme in any case, one space, a non-empty token. */
const BEARER = /^bearer (\S+)$/i;

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * Compares digests, not the strings: both sides are 32 bytes, so the comparison takes the same
 * time for any input and does not reveal the token's length.
 */
function hasToken(authorization: string | undefined, expected: Buffer): boolean {
  const provided = BEARER.exec(authorization ?? "")?.[1];
  return provided !== undefined && timingSafeEqual(digest(provided), expected);
}

export default fp(
  async (app) => {
    if (app.metrics) return;
    const register = new client.Registry();
    client.collectDefaultMetrics({ register });
    const ingestCounter = new client.Counter({
      name: "ingest_events_total",
      help: "Total ingested events",
      registers: [register],
      labelNames: ["source"],
    });
    const droppedCounter = new client.Counter({
      name: "analytics_events_dropped_total",
      help: "Analytics events not stored, by reason",
      registers: [register],
      labelNames: ["reason"],
    });
    const impressionSkipCounter = new client.Counter({
      name: "adserver_impressions_skipped_total",
      help: "Bids of capped line items served but not counted, by reason (rate, stored_cap, error)",
      registers: [register],
      labelNames: ["reason"],
    });
    const requestDuration = new client.Histogram({
      name: "http_request_duration_seconds",
      help: "HTTP request duration by route pattern",
      registers: [register],
      labelNames: ["method", "route", "status"],
      buckets: DURATION_BUCKETS,
    });
    // Read when scraped; only Tinybird has a read budget, other stores report nothing
    new client.Gauge({
      name: "analytics_read_budget_used",
      help: "Tinybird reads counted today (UTC), by share",
      registers: [register],
      labelNames: ["share"],
      collect() {
        const budget = app.analyticsReadBudget;
        if (!budget) return;
        for (const share of READ_SHARES) this.set({ share }, budget.used(share));
      },
    });
    app.decorate("metrics", { register, ingestCounter, droppedCounter, impressionSkipCounter });

    app.addHook("onResponse", async (req, reply) => {
      const route = routeLabel(req);
      // The scrape itself would only measure the scraper
      if (route === METRICS_ROUTE) return;
      requestDuration
        .labels(methodLabel(req.method), route, String(reply.statusCode))
        .observe(reply.elapsedTime / MS_PER_SECOND);
    });

    // No token, no route: the metrics stay private unless a scraper is set up on purpose
    const token = app.config.METRICS_TOKEN;
    if (!token) return;
    const expected = digest(token);

    app.get(
      METRICS_ROUTE,
      { config: { public: true, rateLimit: METRICS_RATE_LIMIT }, schema: { hide: true } },
      async (req, reply) => {
        if (!hasToken(req.headers.authorization, expected)) {
          reply.header("WWW-Authenticate", "Bearer");
          throw app.httpErrors.unauthorized();
        }
        return reply
          .header("Cache-Control", "no-store")
          .type(register.contentType)
          .send(await register.metrics());
      },
    );
  },
  { name: "prom.plugin" },
);
