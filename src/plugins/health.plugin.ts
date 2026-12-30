import type { ClickHouseClient } from "@clickhouse/client";
import { context } from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";
import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, FastifyReply, FastifyRequest, LogLevel } from "fastify";
import fp from "fastify-plugin";
import { deployedVersion } from "../config/version.js";
import { createLoadCache } from "../modules/analytics/load-cache.js";
import { described } from "../utils/api-docs.js";

/* helpers */
function hasClickHouse(
  app: FastifyInstance,
): app is FastifyInstance & { clickhouse: ClickHouseClient } {
  const maybe = (app as unknown as { clickhouse?: unknown }).clickhouse;
  return !!maybe && typeof (maybe as { ping?: unknown }).ping === "function";
}

function errorToString(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function withTimeout<T>(p: Promise<T>, ms: number) {
  return new Promise<{ ok: boolean; error?: string }>((resolve) => {
    const t = setTimeout(() => resolve({ ok: false, error: `timeout ${ms}ms` }), ms);
    p.then(() => {
      clearTimeout(t);
      resolve({ ok: true });
    }).catch((e) => {
      clearTimeout(t);
      resolve({ ok: false, error: errorToString(e) });
    });
  });
}

type Check = { ok: boolean; error?: string };

function getPrisma(app: FastifyInstance): PrismaClient | undefined {
  const a = app as FastifyInstance & { prisma?: PrismaClient };
  return a.prisma;
}

async function probePrisma(app: FastifyInstance, timeoutMs: number) {
  const prisma = getPrisma(app);
  if (!prisma) return { ok: false, error: "missing" };

  // MongoDB only: the client has no SQL `$queryRaw`. Called inside `then`, so a synchronous
  // throw from the client is a failed check (503), not an unhandled 500
  return withTimeout(
    Promise.resolve().then(() => prisma.$runCommandRaw({ ping: 1 })),
    timeoutMs,
  );
}

function tinybirdWrites(app: FastifyInstance): { ok: boolean; error?: string } {
  const writes = app.analyticsWriteHealth;
  if (!writes) return { ok: false, error: "missing" };
  if (!writes.ok()) return { ok: false, error: "last write failed" };
  return { ok: true };
}

/** Every check and the status made of them; `error` texts are for the log only. */
async function probe(app: FastifyInstance) {
  const timeoutMs = app.config.HEALTH_TIMEOUT_MS;
  const checks: { db: Check } & Record<string, Check> = {
    db: await probePrisma(app, timeoutMs),
  };
  // Only a store the app actually writes to is a dependency
  if (app.config.ANALYTICS_STORE === "clickhouse") {
    checks.clickhouse = hasClickHouse(app)
      ? await withTimeout(app.clickhouse.ping(), timeoutMs)
      : { ok: false, error: "missing" };
  }
  // No live call: each Tinybird request counts against the daily limit, and this route is
  // public. The state comes from the writes the app makes anyway
  if (app.config.ANALYTICS_STORE === "tinybird") {
    checks.tinybird = tinybirdWrites(app);
  }
  // Shown only after a failure, so alone it means "degraded" (200), never "down": the platform
  // must not restart the server for an index
  if (app.ttlIndexes.failed) checks.ttl = { ok: false };

  const ok = Object.values(checks).every((c) => c.ok);
  const degraded = !ok && Object.values(checks).some((c) => c.ok);

  return {
    status: ok ? "ok" : degraded ? "degraded" : "down",
    checks,
    version: deployedVersion(app.config),
    timestamp: new Date().toISOString(),
  };
}

/** Pino's levels, least to most strict. */
const LOG_LEVEL_ORDER: readonly LogLevel[] = [
  "trace",
  "debug",
  "info",
  "warn",
  "error",
  "fatal",
  "silent",
];
const HEALTH_LOG_LEVEL: LogLevel = "warn";
const rank = (level: LogLevel): number => LOG_LEVEL_ORDER.indexOf(level);

/**
 * Public, no rate limit (the platform checks every few seconds). Log level "warn": no access log
 * line per check, while a failed check (`req.log.warn`) is still logged. A route level replaces
 * the app's, so an app set stricter ("error", "silent") keeps its own: never louder than the app.
 */
export function healthRouteOptions(appLevel: string) {
  const app = LOG_LEVEL_ORDER.find((level) => level === appLevel);
  const stricter = app !== undefined && rank(app) > rank(HEALTH_LOG_LEVEL);
  const logLevel: LogLevel = stricter ? app : HEALTH_LOG_LEVEL;
  return { config: { public: true, rateLimit: false as const }, logLevel };
}

/* plugin */
export default fp(
  async (app) => {
    app.log.info("Health plugin registered");
    // Set by `ensureTtlIndexAtStart`; this plugin is registered before the ones that call it
    app.decorate("ttlIndexes", { failed: false });

    // The route is public and unlimited (the platform must never get a 429): one result serves
    // every check for HEALTH_CACHE_MS, so a flood pings the database at most once in that time.
    // A "down" result is a value too, kept as long, so an outage is not retried per request
    const results = createLoadCache<Awaited<ReturnType<typeof probe>>>({
      ttlMs: app.config.HEALTH_CACHE_MS,
      failureTtlMs: app.config.HEALTH_CACHE_MS,
      maxKeys: 1,
    });

    // The DB ping every few seconds is not a trace worth keeping (the http span is ignored too)
    const latest = () =>
      results.get("health", () =>
        context.with(suppressTracing(context.active()), () => probe(app)),
      );

    const handler = async (req: FastifyRequest, reply: FastifyReply) => {
      const res = await latest();
      // The missing index was logged at the start: here it would add a line to every check
      const failures = Object.entries(res.checks).filter(
        ([name, check]) => !check.ok && name !== "ttl",
      );
      if (failures.length > 0) req.log.warn({ failures }, "health check failed");
      // Public endpoint: report only up/down, error texts (hosts, drivers) go to the logs
      const checks = Object.fromEntries(
        Object.entries(res.checks).map(([name, check]) => [name, { ok: check.ok }]),
      );
      reply.code(res.status === "down" ? 503 : 200).send({ ...res, checks });
    };

    /** Only the database, from the same cached result: 503 whenever it does not answer. */
    const databaseHandler = async (req: FastifyRequest, reply: FastifyReply) => {
      const { checks, timestamp } = await latest();
      if (!checks.db.ok) req.log.warn({ failures: [["db", checks.db]] }, "health check failed");
      reply
        .code(checks.db.ok ? 200 : 503)
        .send({ status: checks.db.ok ? "ok" : "down", timestamp });
    };

    const options = healthRouteOptions(app.log.level);
    // Description only: the 503 body is the same report, not the error shape
    const report = (summary: string) => ({
      ...options,
      schema: {
        tags: ["health"],
        summary,
        response: {
          200: described("ok or degraded: { status, checks, version, timestamp }"),
          503: described("down: the same report"),
        },
      },
    });
    app.get("/health", report("Liveness and dependency checks"), handler);
    // Probed by the hosting platform and the site's checks
    app.get("/api/health", report("The same checks under /api (the platform's probe)"), handler);
    app.get(
      "/health/db",
      {
        ...options,
        schema: {
          tags: ["health"],
          summary: "The database only",
          response: {
            200: described("The database answers: { status, timestamp }"),
            503: described("It does not: the same body with status down"),
          },
        },
      },
      databaseHandler,
    );
  },
  { name: "health" },
);
