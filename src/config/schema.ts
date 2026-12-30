import type { FromSchema } from "json-schema-to-ts";

/** Highest allowed MAX_SAVED_VIEWS_PER_USER: the saved-views list returns up to this many in one page. */
export const SAVED_VIEWS_HARD_MAX = 100;

export const EnvSchema = {
  $id: "EnvSchema",
  type: "object",
  $defs: { url: { type: "string", format: "uri" } },
  properties: {
    PORT: { type: "integer", minimum: 1, maximum: 65535, default: 3000 },
    HOST: { type: "string", default: "0.0.0.0" },
    FRAME_ANCESTORS: { type: "string" },
    PUBLIC_URL: { $ref: "#/$defs/url", default: "http://localhost:3000" },
    SWAGGER_ENABLE: { type: "string" },
    SWAGGER_UI: { type: "string" },

    DATABASE_URL: { $ref: "#/$defs/url" },
    DEFAULT_FEED_URL: { $ref: "#/$defs/url", default: "https://example.com/feed" },
    JWT_SECRET: { type: "string", minLength: 32 },
    JWT_COOKIE: { type: "string", default: "token" },
    COOKIE_SECRET: { type: "string", minLength: 32 },
    /** No default: cookies are Secure in production unless explicitly "false". */
    COOKIE_SECURE: { type: "string", enum: ["true", "false"] },
    APP_ORIGIN: { $ref: "#/$defs/url" },
    /** Extra allowed origins, comma-separated (exact values, no wildcards). */
    CORS_ORIGINS: { type: "string" },
    NODE_ENV: {
      type: "string",
      enum: ["development", "test", "production"],
      default: "development",
    },
    LOG_LEVEL: {
      type: "string",
      enum: ["fatal", "error", "warn", "info", "debug", "trace", "silent"],
      default: "info",
    },
    // "1": human-readable logs in production too (development always uses them)
    PRETTY_LOGS: { type: "string" },
    // "1": print the route tree at boot in production too (development always prints it)
    PRINT_ROUTES: { type: "string" },
    // How long `/health` waits for each dependency before reporting it down
    HEALTH_TIMEOUT_MS: { type: "integer", minimum: 1, maximum: 30000, default: 1500 },
    // How long one health result is reused: a flood of checks pings the database at most this
    // often. 0 = only checks running at the same moment share one ping
    HEALTH_CACHE_MS: { type: "integer", minimum: 0, maximum: 60000, default: 2000 },
    // Set by Render to the deployed commit; `/health` shows its short form as `version`
    RENDER_GIT_COMMIT: { type: "string", pattern: "^([0-9a-f]{7,40})?$" },

    /** Where ad analytics events go; ClickHouse and Tinybird need their settings below. */
    ANALYTICS_STORE: {
      type: "string",
      enum: ["mongo", "clickhouse", "tinybird"],
      default: "mongo",
    },
    // Mongo store: events expire after this many days (8 = the 7-day summary window + 1 day for
    // the TTL monitor). At most 30: the stored cap below is sized for a short retention
    ANALYTICS_RETENTION_DAYS: { type: "integer", minimum: 1, maximum: 30, default: 8 },
    // Ingest budget across all clients: events accepted per minute, beyond it they are dropped
    ANALYTICS_GLOBAL_EVENTS_PER_MINUTE: {
      type: "integer",
      minimum: 1,
      maximum: 100000,
      default: 600,
    },
    // Mongo store: no new events while the collection holds this many. ≈ 2.3 KB of row data at
    // most, so the maximum (≈ 345 MB without indexes) still fits the 512 MB free Atlas quota
    ANALYTICS_MAX_STORED_EVENTS: { type: "integer", minimum: 1, maximum: 150000, default: 100000 },
    ANALYTICS_BATCH_SIZE: { type: "integer", minimum: 1, maximum: 1000, default: 100 },
    ANALYTICS_FLUSH_MS: { type: "integer", minimum: 100, default: 1000 },
    // How long the public audience summary is reused before the store is read again (0 = never)
    ANALYTICS_SUMMARY_CACHE_MS: { type: "integer", minimum: 0, maximum: 3600000, default: 60000 },
    // How long a `/stats` answer is reused for the same query (0 = never)
    ANALYTICS_STATS_CACHE_MS: { type: "integer", minimum: 0, maximum: 3600000, default: 60000 },
    // `/stats` requests per minute per client on the Tinybird store (each miss is a counted read)
    ANALYTICS_STATS_RATE_LIMIT_MAX: { type: "integer", minimum: 1, maximum: 1000, default: 20 },

    // Tinybird store: writes go to the Events API, reads to the ClickHouse interface. The start
    // fails without both tokens, on a URL with credentials, or on limits checkAnalyticsConfig
    // rejects (src/config/analytics.ts)
    TINYBIRD_API_URL: { $ref: "#/$defs/url", default: "https://api.tinybird.co" },
    TINYBIRD_SQL_URL: { $ref: "#/$defs/url", default: "https://clickhouse.tinybird.co" },
    TINYBIRD_DATASOURCE: {
      type: "string",
      pattern: "^[A-Za-z_][A-Za-z0-9_]{0,63}$",
      default: "analytics_events",
    },
    TINYBIRD_APPEND_TOKEN: { type: "string" },
    TINYBIRD_READ_TOKEN: { type: "string" },
    // Reads a day for the public summary and for `/stats`, each refused (503) once spent
    TINYBIRD_DAILY_SUMMARY_READS: { type: "integer", minimum: 0, maximum: 1000, default: 300 },
    TINYBIRD_DAILY_STATS_READS: { type: "integer", minimum: 0, maximum: 1000, default: 300 },

    // Redis (Upstash) as the second cache level of the analytics reads on the Tinybird store:
    // `redis://` or `rediss://` (required in production), checked by checkRedisConfig
    // (src/config/redis.ts). Unset or empty: no Redis, the app works as without it
    REDIS_URL: { type: "string" },
    // How long a value loaded by any process is served from Redis (0 = the Redis cache is off).
    // Longer than Render's 15-minute sleep, or no entry is fresh after a wake-up
    REDIS_CACHE_FRESH_MS: { type: "integer", minimum: 0, maximum: 86400000, default: 1800000 },

    CLICKHOUSE_SKIP_DDL: { type: "string", default: "true" },
    CLICKHOUSE_URL: { type: "string", default: "http://127.0.0.1:8123" },
    CLICKHOUSE_DB: { type: "string", default: "mydb" },
    CLICKHOUSE_USER: { type: "string", default: "default" },
    CLICKHOUSE_PASSWORD: { type: "string", default: "" },
    CLICKHOUSE_TABLE: { type: "string", default: "events" },
    CLICKHOUSE_CONNECT_TIMEOUT_MS: { type: "integer", default: 3000 },
    CLICKHOUSE_PING_TIMEOUT_MS: { type: "integer", default: 2000 },

    CRON_ENABLE: { type: "string", default: "true" },
    CRON_FEEDS_SCHEDULE: { type: "string", default: "*/10 * * * *" },
    CRON_TZ: { type: "string", default: "UTC" },
    FEEDS_SOURCES: { type: "string" },
    // Items kept per feed after each refresh (older ones are deleted)
    FEEDS_KEEP_PER_FEED: { type: "integer", minimum: 10, maximum: 1000, default: 100 },
    // News older than this is neither served nor kept: hidden on read, deleted on refresh
    FEEDS_MAX_AGE_DAYS: { type: "integer", minimum: 1, maximum: 365, default: 3 },
    // A read of a feed older than this starts a background refresh (the free host sleeps, so
    // cron alone leaves the feed stale for the visitor who wakes it)
    FEEDS_STALE_MINUTES: { type: "integer", minimum: 1, maximum: 1440, default: 30 },
    // Items in one `GET /api/feed` response, newest first
    FEED_RESPONSE_LIMIT: { type: "integer", minimum: 1, maximum: 200, default: 50 },
    // Story pages read per feed per refresh to find a picture (og:image); 0 turns the step off
    FEED_IMAGE_LOOKUPS: { type: "integer", minimum: 0, maximum: 100, default: 20 },
    // The frequency cap window: fixed windows of this many hours from the Unix epoch (24 = a UTC day);
    // a counter document expires when its window ends
    FREQUENCY_WINDOW_HOURS: { type: "integer", minimum: 1, maximum: 8760, default: 24 },
    // Only a bid of a line item with a frequency cap writes a counter document (one per visitor,
    // line item and window). New ones across all visitors per minute; beyond it served uncounted
    IMPRESSION_GLOBAL_PER_MINUTE: { type: "integer", minimum: 1, maximum: 100000, default: 600 },
    // No new counter document while the collection holds this many. ≈ 216 B a document with its
    // indexes: 200 000 ≈ 43 MB, the maximum ≈ 65 MB, next to the analytics cap in the 512 MB quota
    IMPRESSION_MAX_STORED: { type: "integer", minimum: 1, maximum: 300000, default: 200000 },
    RATE_LIMIT_MAX: { type: "integer", minimum: 1 },
    RATE_LIMIT_WINDOW: { type: "string" },
    AUTH_RATE_LIMIT_MAX: { type: "integer", minimum: 1 },
    AUTH_EMAIL_RATE_LIMIT_MAX: { type: "integer", minimum: 1 },
    // Logins and sign-ups per minute from all clients together: each one hashes a password
    AUTH_GLOBAL_RATE_LIMIT_MAX: { type: "integer", minimum: 1, default: 60 },
    // Requests per client per minute that find nothing (no route, a missing static file) or
    // that the session check refuses
    ANON_RATE_LIMIT_MAX: { type: "integer", minimum: 1, default: 60 },
    // Password hashes (64 MiB each) running at once, and how many may wait; past that 503
    HASH_CONCURRENCY: { type: "integer", minimum: 1, maximum: 4, default: 2 },
    HASH_QUEUE_MAX: { type: "integer", minimum: 0, maximum: 1000, default: 20 },
    // Private proxy hops in front of the app (Render: 1). See `trustInternalProxies` in app.ts
    TRUST_PROXY_HOPS: { type: "integer", minimum: 0, default: 1 },
    // Proof that a request came through the site's Vercel project (`openssl rand -hex 32`, the
    // same value as Vercel's Production env): only then is the visitor address it sends used
    // for rate limits. Unset: site visitors share the bucket of a Vercel address; direct callers
    // still count by their own address. A set but malformed value stops the start, so a typo
    // shows in the deploy log instead of quietly putting all visitors into one bucket.
    // `_PREVIOUS` is accepted too while rotating; empty there means "no previous secret" (a
    // value cleared after a rotation must not stop the start)
    EDGE_PROXY_SECRET: { type: "string", pattern: "^[0-9a-f]{64}$" },
    // Bearer token for `GET /metrics` (Prometheus scraper). Unset or empty: no /metrics route
    METRICS_TOKEN: { type: "string", pattern: "^([0-9a-f]{64})?$" },
    EDGE_PROXY_SECRET_PREVIOUS: { type: "string", pattern: "^([0-9a-f]{64})?$" },
    // The shared demo account `POST /api/auth/demo` signs into without a password. Unset or
    // empty: no demo (an empty value left in the host's settings must not stop the server)
    DEMO_ACCOUNT_EMAIL: { type: "string", anyOf: [{ format: "email" }, { maxLength: 0 }] },

    // Ads of these accounts (comma-separated emails) are served to every visitor; any other
    // line item is shown only to its owner. Empty: guests get no ads from the own server
    PUBLIC_AD_OWNER_EMAILS: { type: "string", default: "" },
    // Highest CPM a line item may declare: the own server ranks by the declared price
    MAX_LINE_ITEM_CPM: { type: "number", exclusiveMinimum: 0, maximum: 10000, default: 100 },
    MAX_LINE_ITEMS_PER_USER: { type: "integer", minimum: 1, maximum: 1000, default: 20 },
    MAX_CREATIVES_PER_USER: { type: "integer", minimum: 1, maximum: 1000, default: 20 },
    // Creatives of all accounts together. The heaviest take about 355 KB (HTML full of &nbsp;,
    // with an attribute the parser copies into every paragraph; a picture 205 KB): 355 MB of the
    // free 512 MB, which also hold counters, stories and sessions. 1500 would not fit
    MAX_STORED_CREATIVES: { type: "integer", minimum: 1, maximum: 1000, default: 1000 },
    // Largest uploaded image in bytes: images are stored in the database (free Atlas tier, 512 MB)
    // Saved views (stats slice templates) per account; at least the 2 demo sample views
    MAX_SAVED_VIEWS_PER_USER: {
      type: "integer",
      minimum: 2,
      maximum: SAVED_VIEWS_HARD_MAX,
      default: 20,
    },
    MAX_CREATIVE_IMAGE_BYTES: { type: "integer", minimum: 1024, maximum: 1048576, default: 204800 },
    // Line item creations per client address per minute
    AD_CREATE_RATE_LIMIT_MAX: { type: "integer", minimum: 1, default: 10 },
    // Article pages per client address per minute (public: each one fetches another site)
    ARTICLE_RATE_LIMIT_MAX: { type: "integer", minimum: 1, default: 30 },
    // Article parses running at once on this server, whoever asks; over it the route answers 503.
    // Readers of one story at the same time share a parse and count once
    ARTICLE_MAX_IN_FLIGHT: { type: "integer", minimum: 1, default: 8 },
    // How long a parsed article is reused; 0 = only readers at the same time share a parse
    ARTICLE_CACHE_MS: { type: "integer", minimum: 0, maximum: 3600000, default: 600000 },
    // Registrations per client address per day (kept in memory: a restart resets the count)
    REGISTER_PER_IP_DAILY_MAX: { type: "integer", minimum: 1, default: 20 },
  },
  required: ["DATABASE_URL", "JWT_SECRET", "COOKIE_SECRET"],
  additionalProperties: false,
} as const;
export type Config = FromSchema<typeof EnvSchema>;
