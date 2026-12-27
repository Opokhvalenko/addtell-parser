import { createHash } from "node:crypto";
import type { RedisCachePolicy } from "../../utils/redis-cache.js";
import { exportColumns } from "./csv.js";
import { SummaryResponseSchema } from "./schemas.js";
import type { AudienceSummary, SummaryWindow } from "./service.js";
import { statsCacheKey } from "./service.js";
import { type StatsRequest, TOTAL_COLUMNS } from "./stats-keys.js";
import type { StatRow } from "./types.js";

/**
 * Part of every Redis key. Bump it by hand when the shape or the aggregation of the stats rows
 * or of the summary changes, so a value of the old shape is never read as a new one.
 */
export const REDIS_VALUE_VERSION = "v2";

/** `adtell:<NODE_ENV>:<version>:<store>:<kind>`: a local run and prod, or two stores, never share a value. */
export function redisNamespace(nodeEnv: string, storeName: string, kind: "stats" | "summary") {
  return `adtell:${nodeEnv}:${REDIS_VALUE_VERSION}:${storeName}:${kind}`;
}

/**
 * How long Redis serves the rows of a stats range that has not ended yet («open»): new events
 * still fall into it, so 30 min would hide them. Clamped by `REDIS_CACHE_FRESH_MS`.
 */
export const REDIS_OPEN_FRESH_MS = 5 * 60_000;
/**
 * A range stays open this long after its end, for events stamped before it but stored later: the
 * reporter's flush (`ANALYTICS_FLUSH_MS`, 1 s by default, 10 s on Render), Tinybird's ingest and
 * one read (`TINYBIRD_TIMEOUT_MS`), since an entry is stamped when its load ends. A flush interval
 * near this margin would let a day's last events miss its cache for the long freshness.
 */
export const LATE_EVENT_MARGIN_MS = 60_000;

/** The open freshness for a cache whose long freshness is `cacheFreshMs`: never longer. */
export function openFreshnessMs(cacheFreshMs: number): number {
  return Math.min(REDIS_OPEN_FRESH_MS, cacheFreshMs);
}

/** Whether rows loaded at `loadedAt` may miss events still to come in `query`'s range. */
export function isOpenRange(query: Pick<StatsRequest, "toExclusive">, loadedAt: number): boolean {
  return loadedAt < query.toExclusive.getTime() + LATE_EVENT_MARGIN_MS;
}

/**
 * The Redis rules for one stats query. Freshness follows the load time, not the request time:
 * rows loaded at 23:58 for «today» stay short-lived after midnight. An empty result of an open
 * range is not written (the first event may come any second); a closed one is final.
 */
export function statsRedisPolicy(
  query: Pick<StatsRequest, "toExclusive">,
  freshness: { freshMs: number; openFreshMs: number },
): Required<RedisCachePolicy<StatRow[]>> {
  return {
    freshMs: (loadedAt) =>
      isOpenRange(query, loadedAt) ? freshness.openFreshMs : freshness.freshMs,
    keep: (rows, loadedAt) => rows.length > 0 || !isOpenRange(query, loadedAt),
  };
}

/** The stats key: a hash of the memory cache's key, so one key definition serves both levels. */
export function statsRedisKey(query: StatsRequest): string {
  return createHash("sha256").update(statsCacheKey(query)).digest("hex");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isCell(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

/** A total column: a count or a sum, never null or text (the page would fail on it). */
function isTotal(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Rows read back from Redis for `query`: at most `query.limit` rows, each with exactly the
 * columns the routes and the CSV read (`exportColumns`), each cell a string, a number or null;
 * in paged mode also every total column, each a number.
 */
export function isStatRowsFor(query: StatsRequest): (value: unknown) => value is StatRow[] {
  const columns = exportColumns(query);
  const totals: readonly string[] = query.page === undefined ? [] : Object.values(TOTAL_COLUMNS);
  return (value: unknown): value is StatRow[] => {
    if (!Array.isArray(value) || value.length > query.limit) return false;
    return value.every((row) => {
      if (!isPlainObject(row)) return false;
      const keys = Object.keys(row);
      return (
        keys.length === columns.length + totals.length &&
        columns.every((column) => Object.hasOwn(row, column) && isCell(row[column])) &&
        totals.every((column) => Object.hasOwn(row, column) && isTotal(row[column]))
      );
    });
  };
}

/**
 * A summary read back from Redis for `window`: exactly the fields of the response schema with
 * their types, and the same days as the window (a summary of another window is not this one).
 */
export function isSummaryFor(window: SummaryWindow): (value: unknown) => value is AudienceSummary {
  const fields = Object.entries(SummaryResponseSchema.properties);
  return (value: unknown): value is AudienceSummary => {
    if (!isPlainObject(value)) return false;
    if (Object.keys(value).length !== fields.length) return false;
    const typed = fields.every(([name, schema]) => {
      const field = value[name];
      return schema.type === "string"
        ? typeof field === "string"
        : Number.isSafeInteger(field) && (field as number) >= schema.minimum;
    });
    return typed && value.from === window.fromDay && value.to === window.toDay;
  };
}
