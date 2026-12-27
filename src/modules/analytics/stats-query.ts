import { MAX_STATS_RANGE_DAYS, type StatsQueryString } from "./schemas.js";
import { GROUP_KEYS, METRIC_KEYS, type StatsRequest } from "./stats-keys.js";

export const DAY_MS = 86_400_000;
const DEFAULT_STATS_LIMIT = 100;
/**
 * Days a stats query may name: ClickHouse/Tinybird `DateTime` holds 1970-01-01 to 2106-02-07, and
 * a date outside would spend a counted read only to fail.
 */
const FIRST_STATS_DAY = "1970-01-01";
const LAST_STATS_DAY = "2106-02-06";

export class InvalidStatsQueryError extends Error {}

/**
 * The keys of a comma-separated list, or 400 for a key outside `allowed` (case-sensitive).
 * Empty parts are skipped, so an absent or empty list gives `[]` (the caller's default).
 * The message lists the allowed keys and does not echo the input.
 */
function keysOf<K extends string>(
  name: string,
  raw: string | undefined,
  allowed: readonly K[],
): K[] {
  const keys = (raw ?? "")
    .split(",")
    .map((key) => key.trim())
    .filter(Boolean);
  const known: ReadonlySet<string> = new Set(allowed);
  const isAllowed = (key: string): key is K => known.has(key);
  if (!keys.every(isAllowed)) {
    throw new InvalidStatsQueryError(
      `${name} must be a comma-separated list of: ${allowed.join(", ")}`,
    );
  }
  return keys;
}

/** Validates real calendar dates, `from <= to`, the maximum range and the key lists. */
export function parseStatsQuery(q: StatsQueryString): StatsRequest {
  const from = new Date(`${q.from}T00:00:00Z`);
  const to = new Date(`${q.to}T00:00:00Z`);
  // V8 rolls impossible days over (`2026-04-31` becomes 1 May): compare back to the input
  const isReal = (d: Date, raw: string) =>
    !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === raw;
  if (!isReal(from, q.from) || !isReal(to, q.to)) {
    throw new InvalidStatsQueryError("from and to must be real dates (YYYY-MM-DD)");
  }
  if (q.from < FIRST_STATS_DAY || q.to > LAST_STATS_DAY) {
    throw new InvalidStatsQueryError(`Dates must be from ${FIRST_STATS_DAY} to ${LAST_STATS_DAY}`);
  }
  if (from > to) throw new InvalidStatsQueryError("from must not be after to");
  const days = (to.getTime() - from.getTime()) / DAY_MS + 1;
  if (days > MAX_STATS_RANGE_DAYS) {
    throw new InvalidStatsQueryError(`The range must not exceed ${MAX_STATS_RANGE_DAYS} days`);
  }

  const groupBy = keysOf("groupBy", q.groupBy, GROUP_KEYS);
  const metrics = keysOf("metrics", q.metrics, METRIC_KEYS);

  return {
    from,
    toExclusive: new Date(to.getTime() + DAY_MS),
    groupBy: groupBy.length ? [...new Set(groupBy)] : ["day"],
    metrics: metrics.length ? [...new Set(metrics)] : ["count"],
    limit: q.limit ?? DEFAULT_STATS_LIMIT,
  };
}
