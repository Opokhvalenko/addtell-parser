import { createHash } from "node:crypto";
import { exportColumns } from "./csv.js";
import { SummaryResponseSchema } from "./schemas.js";
import type { AudienceSummary, SummaryWindow } from "./service.js";
import { statsCacheKey } from "./service.js";
import type { StatsRequest } from "./store.js";
import type { StatRow } from "./types.js";

/**
 * Part of every Redis key. Bump it by hand when the shape or the aggregation of the stats rows
 * or of the summary changes, so a value of the old shape is never read as a new one.
 */
export const REDIS_VALUE_VERSION = "v1";

/** `adtell:<NODE_ENV>:v1:<store>:<kind>`: a local run and prod, or two stores, never share a value. */
export function redisNamespace(nodeEnv: string, storeName: string, kind: "stats" | "summary") {
  return `adtell:${nodeEnv}:${REDIS_VALUE_VERSION}:${storeName}:${kind}`;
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

/**
 * Rows read back from Redis for `query`: at most `query.limit` rows, each with exactly the
 * columns the routes and the CSV read (`exportColumns`), each cell a string, a number or null.
 */
export function isStatRowsFor(query: StatsRequest): (value: unknown) => value is StatRow[] {
  const columns = exportColumns(query);
  return (value: unknown): value is StatRow[] => {
    if (!Array.isArray(value) || value.length > query.limit) return false;
    return value.every((row) => {
      if (!isPlainObject(row)) return false;
      const keys = Object.keys(row);
      return (
        keys.length === columns.length &&
        columns.every((column) => Object.hasOwn(row, column) && isCell(row[column]))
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
