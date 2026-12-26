/**
 * Loaded before every test file (`tsx --import`). Fills in a local test database and dummy
 * secrets, but never overrides variables that are already set. The final values are then
 * checked here, before any test file (and so before Prisma) is imported: a remote
 * DATABASE_URL exported in the shell stops the run instead of reaching that database.
 */
import { assertLocalRedis, assertLocalTestDatabase } from "./db-guard.ts";
import { REDIS_TEST_URL } from "./redis-test-url.ts";

/** @type {Record<string, string>} */
const TEST_DEFAULTS = {
  NODE_ENV: "test",
  DATABASE_URL: "mongodb://localhost:27019/adtell_test?replicaSet=rs0&directConnection=true",
  JWT_SECRET: "test-jwt-secret-that-is-at-least-32-chars",
  COOKIE_SECRET: "test-cookie-secret-that-is-at-least-32-chars",
  APP_ORIGIN: "http://localhost:5173",
  CRON_ENABLE: "false",
  LOG_LEVEL: "silent",
  OTEL_SDK_DISABLED: "true",
  // Suites register many users from one address; the limit itself has its own test
  AUTH_RATE_LIMIT_MAX: "1000",
  REGISTER_PER_IP_DAILY_MAX: "1000",
  AD_CREATE_RATE_LIMIT_MAX: "1000",
  ARTICLE_RATE_LIMIT_MAX: "1000",
  // Suites make many 401/404 and logins from one address; these limits have their own tests
  ANON_RATE_LIMIT_MAX: "1000",
  AUTH_GLOBAL_RATE_LIMIT_MAX: "1000",
  // Each check pings the database, so a test sees a change at once; the cache has its own test
  HEALTH_CACHE_MS: "0",
  // Each article read fetches its page, as the route tests expect; the cache has its own tests
  ARTICLE_CACHE_MS: "0",
};

for (const [key, value] of Object.entries(TEST_DEFAULTS)) {
  process.env[key] ??= value;
}

// Always empty, whatever the shell or a `.env` says: env-schema's dotenv fills only variables
// that are not set, so an Upstash URL in `.env` can never reach a test. Suites that need Redis
// set it to REDIS_TEST_URL themselves, which is checked below
process.env.REDIS_URL = "";

try {
  assertLocalTestDatabase(process.env.DATABASE_URL, process.env.NODE_ENV);
  assertLocalRedis(REDIS_TEST_URL);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
