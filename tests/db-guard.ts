/**
 * Pure checks, so `test-env.mjs` can run them before any test file (and therefore before Prisma)
 * is loaded. The app imports are the database and Redis URL parsers, which have no runtime
 * dependencies.
 */
import {
  databaseHosts,
  isLocalDatabaseUrl,
  LOCAL_HOSTS,
  remoteHostsLabel,
} from "../src/config/database.js";
import { parseRedisUrl } from "../src/config/redis.js";

export const REFUSAL_PREFIX = "Refusing to run tests";

/**
 * Tests wipe collections, so they must never touch a shared or production database.
 * The error names hosts only: the URL can carry credentials.
 * Limit: with `replicaSet=` and no `directConnection=true`, the driver also follows the member
 * list stored in the local server; the default test URL pins `directConnection=true`.
 */
export function assertLocalTestDatabase(
  databaseUrl: string | undefined,
  nodeEnv: string | undefined,
): void {
  if (nodeEnv !== "test") {
    throw new Error(`${REFUSAL_PREFIX}: NODE_ENV must be "test" (got ${nodeEnv ?? "none"})`);
  }
  if (!databaseUrl) {
    throw new Error(`${REFUSAL_PREFIX}: DATABASE_URL is empty`);
  }
  // SRV records resolve to remote cluster members, never to a local container
  if (databaseUrl.startsWith("mongodb+srv:")) {
    throw new Error(`${REFUSAL_PREFIX}: mongodb+srv URLs point to a remote cluster`);
  }
  if (databaseHosts(databaseUrl) === null) {
    throw new Error(`${REFUSAL_PREFIX}: DATABASE_URL is not a plain mongodb:// URL`);
  }
  if (!isLocalDatabaseUrl(databaseUrl)) {
    throw new Error(
      `${REFUSAL_PREFIX}: DATABASE_URL must point to localhost (got ${remoteHostsLabel(databaseUrl)})`,
    );
  }
}

/**
 * Tests write and delete Redis keys, so they must never reach Upstash or any shared Redis.
 * The URL is parsed by the parser the app's client uses, so the host checked here is the host
 * the client connects to. The error names the host only: the URL carries the password.
 */
export function assertLocalRedis(redisTestUrl: string | undefined): void {
  let host: string;
  try {
    const target = parseRedisUrl(redisTestUrl);
    if (target === null) throw new Error("empty");
    host = target.host;
  } catch {
    throw new Error(`${REFUSAL_PREFIX}: REDIS_TEST_URL is not a plain redis:// URL`);
  }
  // The parser drops IPv6 brackets; LOCAL_HOSTS keeps them, as the Mongo URLs write them
  const listed = host.includes(":") ? `[${host}]` : host;
  if (!LOCAL_HOSTS.has(listed)) {
    throw new Error(`${REFUSAL_PREFIX}: REDIS_TEST_URL must point to localhost (got host=${host})`);
  }
}
