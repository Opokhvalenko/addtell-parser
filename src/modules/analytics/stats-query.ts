import { NON_FINITE_MESSAGE } from "../../utils/finite-numbers.js";
import { MAX_STATS_RANGE_DAYS, type StatsQueryString } from "./schemas.js";
import { GROUP_KEYS, METRIC_KEYS, type StatsRequest } from "./stats-keys.js";

export const DAY_MS = 86_400_000;
/** The old answer's rows and a page's rows when the query does not say. */
const DEFAULT_STATS_LIMIT = 100;
/** The deepest row a page may reach: past it, narrow the range or the filters. */
const MAX_PAGED_ROWS = 100_000;
/**
 * Days a stats query may name: ClickHouse/Tinybird `DateTime` holds 1970-01-01 to 2106-02-07, and
 * a date outside would spend a counted read only to fail.
 */
const FIRST_STATS_DAY = "1970-01-01";
const LAST_STATS_DAY = "2106-02-06";

/**
 * Number keys of both stats routes. Ajv turns `Infinity`, `-Infinity` and `1e400` into an
 * infinite number and skips `minimum` / `maximum` for it, so the parser refuses them.
 */
const NUMBER_KEYS = ["cpmMin", "cpmMax", "limit", "page", "pageSize"] as const;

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

/** Validates finite numbers, real calendar dates, `from <= to`, the maximum range and the key lists. */
export function parseStatsQuery(q: StatsQueryString): StatsRequest {
  if (NUMBER_KEYS.some((key) => q[key] !== undefined && !Number.isFinite(q[key]))) {
    throw new InvalidStatsQueryError(NON_FINITE_MESSAGE);
  }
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
    ...filtersOf(q),
    ...rowsOf(q),
  };
}

/** The equality and CPM filters; a key that was not sent stays out of the request. */
function filtersOf(q: StatsQueryString): Partial<StatsRequest> {
  if (q.cpmMin !== undefined && q.cpmMax !== undefined && q.cpmMin > q.cpmMax) {
    throw new InvalidStatsQueryError("cpmMin must not be above cpmMax");
  }
  return {
    ...(q.event === undefined ? {} : { events: [q.event] }),
    ...(q.adapter === undefined ? {} : { adapter: q.adapter }),
    ...(q.creativeId === undefined ? {} : { creativeId: q.creativeId }),
    ...(q.cpmMin === undefined ? {} : { cpmMin: q.cpmMin }),
    ...(q.cpmMax === undefined ? {} : { cpmMax: q.cpmMax }),
  };
}

/**
 * The old mode (`limit` rows) or, when `page` or `pageSize` is sent, a page. Defaults are set
 * only here, after the mode is known, so today's `limit=100` query stays in the old mode.
 */
function rowsOf(q: StatsQueryString): Pick<StatsRequest, "limit" | "page"> {
  if (q.page === undefined && q.pageSize === undefined) {
    return { limit: q.limit ?? DEFAULT_STATS_LIMIT };
  }
  if (q.limit !== undefined) {
    throw new InvalidStatsQueryError("limit cannot be used with page or pageSize");
  }
  const page = q.page ?? 1;
  const pageSize = q.pageSize ?? DEFAULT_STATS_LIMIT;
  if (page * pageSize > MAX_PAGED_ROWS) {
    throw new InvalidStatsQueryError(`page × pageSize must not exceed ${MAX_PAGED_ROWS}`);
  }
  return { page, limit: pageSize };
}
