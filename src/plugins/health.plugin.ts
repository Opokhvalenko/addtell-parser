import type { ClickHouseClient } from "@clickhouse/client";
import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import { deployedVersion } from "../config/version.js";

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

function getPrisma(app: FastifyInstance): PrismaClient | undefined {
  const a = app as FastifyInstance & { prisma?: PrismaClient };
  return a.prisma;
}

async function probePrisma(app: FastifyInstance, timeoutMs: number) {
  const prisma = getPrisma(app);
  if (!prisma) return { ok: false, error: "missing" };

  const candidate = prisma as unknown as {
    $runCommandRaw?: (cmd: unknown) => Promise<unknown>;
    $queryRaw?: TemplateStringsArray | ((...args: unknown[]) => Promise<unknown>);
  };

  if (typeof candidate.$runCommandRaw === "function") {
    return withTimeout(candidate.$runCommandRaw({ ping: 1 }), timeoutMs);
  }
  if (typeof candidate.$queryRaw === "function") {
    // @ts-expect-error
    return withTimeout(prisma.$queryRaw`SELECT 1`, timeoutMs);
  }
  return { ok: false, error: "unknown client" };
}

function tinybirdWrites(app: FastifyInstance): { ok: boolean; error?: string } {
  const writes = app.analyticsWriteHealth;
  if (!writes) return { ok: false, error: "missing" };
  if (!writes.ok()) return { ok: false, error: "last write failed" };
  return { ok: true };
}

/* plugin */
export default fp(
  async (app) => {
    app.log.info("Health plugin registered");
    const timeoutMs = app.config.HEALTH_TIMEOUT_MS;
    const version = deployedVersion(app.config);

    async function probe() {
      const checks: Record<string, { ok: boolean; error?: string }> = {};

      checks.db = await probePrisma(app, timeoutMs);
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

      const ok = Object.values(checks).every((c) => c.ok);
      const degraded = !ok && Object.values(checks).some((c) => c.ok);

      return {
        status: ok ? "ok" : degraded ? "degraded" : "down",
        checks,
        version,
        timestamp: new Date().toISOString(),
      };
    }

    const handler = async (req: FastifyRequest, reply: FastifyReply) => {
      const res = await probe();
      const failures = Object.entries(res.checks).filter(([, check]) => !check.ok);
      if (failures.length > 0) req.log.warn({ failures }, "health check failed");
      // Public endpoint: report only up/down, error texts (hosts, drivers) go to the logs
      const checks = Object.fromEntries(
        Object.entries(res.checks).map(([name, check]) => [name, { ok: check.ok }]),
      );
      reply.code(res.status === "down" ? 503 : 200).send({ ...res, checks });
    };

    const routeOpts = { config: { public: true, rateLimit: false } } as const;
    app.get("/health", routeOpts, handler);
    app.get("/api/health", routeOpts, handler);
  },
  { name: "health" },
);
