import type { PrismaClient } from "@prisma/client";
import type { Config } from "../config/schema.js";

type IndexInfo = { name: string; expireAfterSeconds?: number };
type ListIndexesResult = { cursor?: { firstBatch?: IndexInfo[] } };

/** All this module needs from Prisma, so the startup hooks and `npm run db:push` share it. */
export type RawCommandClient = Pick<PrismaClient, "$runCommandRaw">;

/** Documents in `collection` are deleted once `field` is older than `seconds`. */
export type TtlIndexSpec = { collection: string; field: string; seconds: number };

type TtlConfig = Pick<
  Config,
  "FREQUENCY_WINDOW_HOURS" | "ANALYTICS_RETENTION_DAYS" | "ANALYTICS_STORE"
>;

const HOUR_SECONDS = 3600;
const DAY_SECONDS = 86_400;
/** MongoDB removes a refresh token this long after it expires (the TTL monitor runs every 60 s). */
const EXPIRED_TOKEN_GRACE_SECONDS = 1;

/** Every anonymous `/api/bid` stores an impression; only the frequency window is ever read. */
export function impressionTtl(config: TtlConfig): TtlIndexSpec {
  return {
    collection: "Impression",
    field: "at",
    seconds: config.FREQUENCY_WINDOW_HOURS * HOUR_SECONDS,
  };
}

export function analyticsEventTtl(config: TtlConfig): TtlIndexSpec {
  return {
    collection: "AnalyticsEvent",
    field: "ts",
    seconds: config.ANALYTICS_RETENTION_DAYS * DAY_SECONDS,
  };
}

/** Expired refresh tokens were only removed when the same user signed in again. */
export const REFRESH_TOKEN_TTL: TtlIndexSpec = {
  collection: "RefreshToken",
  field: "expiresAt",
  seconds: EXPIRED_TOKEN_GRACE_SECONDS,
};

/**
 * The TTL indexes the app relies on. `prisma db push` drops them (Prisma cannot declare them),
 * so `npm run db:push` restores exactly this list. Analytics events live in Mongo only when
 * that is the configured store.
 */
export function ttlIndexSpecs(config: TtlConfig): TtlIndexSpec[] {
  return [
    impressionTtl(config),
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

/**
 * Makes MongoDB delete documents once `spec.field` is older than `spec.seconds`.
 * Runs at startup and from `npm run db:push`; it is idempotent and also updates the expiry when
 * the configured retention changes.
 */
export async function ensureTtlIndex(client: RawCommandClient, spec: TtlIndexSpec): Promise<void> {
  const { collection, field } = spec;
  const name = `${field}_ttl`;
  const expireAfterSeconds = Math.max(1, Math.round(spec.seconds));
  const existing = (await listIndexes(client, collection)).find((index) => index.name === name);

  if (!existing) {
    await client.$runCommandRaw({
      createIndexes: collection,
      indexes: [{ key: { [field]: 1 }, name, expireAfterSeconds }],
    });
  } else if (existing.expireAfterSeconds !== expireAfterSeconds) {
    await client.$runCommandRaw({ collMod: collection, index: { name, expireAfterSeconds } });
  }
}
