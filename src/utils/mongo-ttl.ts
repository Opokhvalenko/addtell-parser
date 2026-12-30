import type { Prisma } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import type { Config } from "../config/schema.js";

type IndexInfo = { name: string; expireAfterSeconds?: number };
type ListIndexesResult = { cursor?: { firstBatch?: IndexInfo[] } };

/**
 * All this module needs from Prisma, so the startup hooks and `npm run db:push` share it. A plain
 * Promise, so a test can wrap the real client; `PrismaClient` fits as it is.
 */
export type RawCommandClient = {
  $runCommandRaw(command: Prisma.InputJsonObject): Promise<Prisma.JsonObject>;
};

/** Documents in `collection` are deleted once `field` is older than `seconds`. */
export type TtlIndexSpec = { collection: string; field: string; seconds: number };

type TtlConfig = Pick<Config, "ANALYTICS_RETENTION_DAYS" | "ANALYTICS_STORE">;

const DAY_SECONDS = 86_400;
/** MongoDB removes a document this long after its `expiresAt` (the TTL monitor runs every 60 s). */
const EXPIRED_GRACE_SECONDS = 1;

/** Frequency cap counters: one document per visitor, line item and window (no Prisma model). */
export const FREQUENCY_COUNTER_COLLECTION = "FrequencyCounter";

/** A counter is removed once its window has ended (`expiresAt` is the window end). */
export const FREQUENCY_COUNTER_TTL: TtlIndexSpec = {
  collection: FREQUENCY_COUNTER_COLLECTION,
  field: "expiresAt",
  seconds: EXPIRED_GRACE_SECONDS,
};

/** The collection behind the Prisma model `AnalyticsEvent`. */
export const ANALYTICS_EVENT_COLLECTION = "AnalyticsEvent";

export function analyticsEventTtl(config: TtlConfig): TtlIndexSpec {
  return {
    collection: ANALYTICS_EVENT_COLLECTION,
    field: "ts",
    seconds: config.ANALYTICS_RETENTION_DAYS * DAY_SECONDS,
  };
}

/** Expired refresh tokens were only removed when the same user signed in again. */
export const REFRESH_TOKEN_TTL: TtlIndexSpec = {
  collection: "RefreshToken",
  field: "expiresAt",
  seconds: EXPIRED_GRACE_SECONDS,
};

/**
 * The TTL indexes the app relies on. `prisma db push` drops them (Prisma cannot declare them),
 * so `npm run db:push` restores exactly this list. Analytics events live in Mongo only when
 * that is the configured store.
 */
export function ttlIndexSpecs(config: TtlConfig): TtlIndexSpec[] {
  return [
    FREQUENCY_COUNTER_TTL,
    ...(config.ANALYTICS_STORE === "mongo" ? [analyticsEventTtl(config)] : []),
    REFRESH_TOKEN_TTL,
  ];
}

/** MongoDB answers `listIndexes` on a collection that does not exist yet with this code. */
const NAMESPACE_NOT_FOUND = "NamespaceNotFound";

async function listIndexes(client: RawCommandClient, collection: string): Promise<IndexInfo[]> {
  try {
    const res = (await client.$runCommandRaw({ listIndexes: collection })) as ListIndexesResult;
    return res.cursor?.firstBatch ?? [];
  } catch (error) {
    // Prisma reports Mongo errors only as text (meta.code is "unknown")
    if (error instanceof Error && error.message.includes(NAMESPACE_NOT_FOUND)) return [];
    throw error;
  }
}

/** What `ensureTtlIndex` did; `rebuilt`: collMod failed (`reason`), so drop + create. */
export type TtlIndexOutcome =
  { action: "created" | "updated" | "unchanged" } | { action: "rebuilt"; reason: unknown };

/** MongoDB's answer to dropping an index that is not there (Prisma gives only the text). */
const INDEX_NOT_FOUND = "IndexNotFound";

/**
 * Makes MongoDB delete documents once `spec.field` is older than `spec.seconds`.
 * Runs at startup and from `npm run db:push`; it is idempotent and also updates the expiry when
 * the configured retention changes.
 */
export async function ensureTtlIndex(
  client: RawCommandClient,
  spec: TtlIndexSpec,
): Promise<TtlIndexOutcome> {
  const { collection, field } = spec;
  const name = `${field}_ttl`;
  const expireAfterSeconds = Math.max(1, Math.round(spec.seconds));
  const existing = (await listIndexes(client, collection)).find((index) => index.name === name);

  const create = () =>
    client.$runCommandRaw({
      createIndexes: collection,
      indexes: [{ key: { [field]: 1 }, name, expireAfterSeconds }],
    });

  if (!existing) {
    await create();
    return { action: "created" };
  }
  if (existing.expireAfterSeconds === expireAfterSeconds) return { action: "unchanged" };
  try {
    await client.$runCommandRaw({ collMod: collection, index: { name, expireAfterSeconds } });
    return { action: "updated" };
  } catch (reason) {
    // A host that refuses collMod would keep the old expiry for good: rebuild the index instead.
    // Any collMod error leads here, a transient one too; if the create then fails, the error
    // reaches the caller (the collection has no expiry until the next start or db:push).
    // An index already gone is fine: another instance starting at the same time dropped it, and
    // creating the same index twice is a no-op
    await client.$runCommandRaw({ dropIndexes: collection, index: name }).catch((err: unknown) => {
      if (!(err instanceof Error && err.message.includes(INDEX_NOT_FOUND))) throw err;
    });
    await create();
    return { action: "rebuilt", reason };
  }
}

/**
 * `ensureTtlIndex` when the server starts. An error does not stop the start: it is logged here,
 * once, and `/health` shows `checks.ttl` until the next start. A database that does not answer at
 * all does stop it: Fastify's `pluginTimeout` (`app.ts`) ends the hook first.
 */
export function ensureTtlIndexAtStart(app: FastifyInstance, spec: TtlIndexSpec): void {
  app.addHook("onReady", async () => {
    const fields = { collection: spec.collection, expireAfterSeconds: spec.seconds };
    try {
      const outcome = await ensureTtlIndex(app.prisma, spec);
      if (outcome.action === "rebuilt") {
        // Between the drop and the create the collection had no expiry: say so loudly
        app.log.warn({ ...fields, err: outcome.reason }, "collMod refused, TTL index rebuilt");
      } else {
        app.log.info({ ...fields, action: outcome.action }, "TTL index ensured");
      }
    } catch (err) {
      app.ttlIndexes.failed = true;
      app.log.error({ ...fields, err }, "could not ensure the TTL index");
    }
  });
}
