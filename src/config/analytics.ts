import type { Config } from "./schema.js";

export type AnalyticsConfig = Pick<
  Config,
  | "ANALYTICS_STORE"
  | "ANALYTICS_GLOBAL_EVENTS_PER_MINUTE"
  | "TINYBIRD_API_URL"
  | "TINYBIRD_SQL_URL"
  | "TINYBIRD_APPEND_TOKEN"
  | "TINYBIRD_READ_TOKEN"
  | "TINYBIRD_DAILY_SUMMARY_READS"
  | "TINYBIRD_DAILY_STATS_READS"
>;

/** Tinybird's free plan: requests a day (reads only; Events API writes are not counted). */
export const TINYBIRD_DAILY_REQUESTS = 1_000;
/** Reads left for restarts, the CLI and the UI: the two read shares may use the rest. */
export const TINYBIRD_RESERVED_READS = 300;
/** The datafile's TTL (`tinybird/datasources/analytics_events.datasource`). */
export const TINYBIRD_TTL_DAYS = 8;
/** Upper bound of one stored row: the byte budgets of `toRow` plus the fixed-size columns. */
export const MAX_ROW_BYTES = 2_300;
/** 60 % of the free plan's 10 GB: room for TTL applied late (at merges) and for other tables. */
export const TINYBIRD_STORAGE_LIMIT_BYTES = 6_000_000_000;

/**
 * Shortest summary cache time on Tinybird: 5 min = at most 288 summary reads a day, inside the
 * default summary share of 300.
 */
export const TINYBIRD_MIN_SUMMARY_CACHE_MS = 5 * 60_000;
/** How long a failed analytics read is reused, so an outage does not spend a read per request. */
export const TINYBIRD_FAILURE_CACHE_MS = 60_000;
/** Distinct `/stats` queries kept in the cache. */
export const STATS_CACHE_MAX_KEYS = 100;

const MINUTES_PER_DAY = 1_440;

/**
 * Most bytes the public ingest can store on Tinybird before the TTL removes them. The per-minute
 * budget is per process, so this holds for one instance (Render runs one).
 */
export function worstCaseStoredBytes(eventsPerMinute: number): number {
  return eventsPerMinute * MINUTES_PER_DAY * TINYBIRD_TTL_DAYS * MAX_ROW_BYTES;
}

/**
 * Refuses a Tinybird setup that could leak a token, spend the daily request limit or fill the
 * free storage. Messages name the variable only, never its value.
 */
export function checkAnalyticsConfig(config: AnalyticsConfig): void {
  if (config.ANALYTICS_STORE !== "tinybird") return;
  for (const name of ["TINYBIRD_APPEND_TOKEN", "TINYBIRD_READ_TOKEN"] as const) {
    const token = config[name];
    if (!token?.trim()) throw new Error(`${name} is required when ANALYTICS_STORE=tinybird`);
    // A pasted space or newline would end up in the Authorization header
    if (/\s/.test(token)) throw new Error(`${name} must not contain whitespace`);
  }
  for (const name of ["TINYBIRD_API_URL", "TINYBIRD_SQL_URL"] as const) {
    let url: URL;
    try {
      url = new URL(config[name]);
    } catch {
      // URL's own error carries the whole input, credentials included
      throw new Error(`${name} must be a valid https URL`);
    }
    if (url.protocol !== "https:") throw new Error(`${name} must use https`);
    if (url.username || url.password || url.search || url.hash) {
      throw new Error(`${name} must not contain credentials, a query or a fragment`);
    }
  }
  const reads = config.TINYBIRD_DAILY_SUMMARY_READS + config.TINYBIRD_DAILY_STATS_READS;
  if (reads > TINYBIRD_DAILY_REQUESTS - TINYBIRD_RESERVED_READS) {
    throw new Error(
      "TINYBIRD_DAILY_SUMMARY_READS + TINYBIRD_DAILY_STATS_READS must leave " +
        `${TINYBIRD_RESERVED_READS} of ${TINYBIRD_DAILY_REQUESTS} daily requests`,
    );
  }
  if (
    worstCaseStoredBytes(config.ANALYTICS_GLOBAL_EVENTS_PER_MINUTE) > TINYBIRD_STORAGE_LIMIT_BYTES
  ) {
    throw new Error(
      "ANALYTICS_GLOBAL_EVENTS_PER_MINUTE is too high for ANALYTICS_STORE=tinybird: " +
        `${TINYBIRD_TTL_DAYS} days of events could exceed the storage limit`,
    );
  }
}
