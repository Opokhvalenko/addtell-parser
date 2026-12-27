import {
  BID_RESPONSE_EVENT,
  type GroupKey,
  type MetricKey,
  OWN_AD_SERVER_ADAPTER,
  type StatsRequest,
} from "./stats-keys.js";

type QueryParam = string | number | string[];

/**
 * The stats SELECT for ClickHouse SQL (the ClickHouse store and Tinybird's ClickHouse interface).
 * Values go in `params`, never into the text; `table` is an escaped identifier.
 */
export function clickhouseStatsQuery(
  q: StatsRequest,
  table: string,
): { sql: string; params: Record<string, QueryParam> } {
  const groupExprs: Record<GroupKey, string> = {
    day: "toDate(ts) AS day",
    event: "event",
    adapter: "adapter",
  };
  const metricExprs: Record<MetricKey, string> = {
    count: "count() AS count",
    wins: "countIf(event IN ('bidWon','win')) AS wins",
    // Code constants, not input: safe in the text
    bids: `countIf(event = '${BID_RESPONSE_EVENT}' OR (event IN ('bidWon','win') AND adapter = '${OWN_AD_SERVER_ADAPTER}')) AS bids`,
    cpmAvg: "avgIf(cpm, event IN ('bidWon','win')) AS cpmAvg",
  };
  const columns = [...q.groupBy.map((g) => groupExprs[g]), ...q.metrics.map((m) => metricExprs[m])];
  const sql = `
    SELECT ${columns.join(", ")}
    FROM ${table}
    WHERE ts >= {from:DateTime} AND ts < {to:DateTime}
    ${q.events ? "AND event IN {events:Array(String)}" : ""}
    ${q.groupBy.length ? `GROUP BY ${q.groupBy.join(", ")} ORDER BY ${q.groupBy.join(", ")}` : ""}
    LIMIT {limit:UInt32}
  `;
  return {
    sql,
    params: {
      from: toClickHouseDateTime(q.from),
      to: toClickHouseDateTime(q.toExclusive),
      limit: q.limit,
      ...(q.events ? { events: [...q.events] } : {}),
    },
  };
}

const QUOTED_ESCAPES: ReadonlyArray<readonly [string, string]> = [
  ["\\", "\\\\"],
  ["'", "\\'"],
  ["\n", "\\n"],
  ["\t", "\\t"],
  ["\r", "\\r"],
  ["\0", "\\0"],
];

const escapeText = (text: string): string =>
  QUOTED_ESCAPES.reduce((out, [from, to]) => out.replaceAll(from, to), text);

/**
 * A query parameter in ClickHouse's escaped text format: a string escaped, an array as
 * `['a','b']` with each item escaped and quoted, a number as it is.
 */
export function formatQueryParam(value: QueryParam): string {
  if (Array.isArray(value)) return `[${value.map((item) => `'${escapeText(item)}'`).join(",")}]`;
  return typeof value === "string" ? escapeText(value) : String(value);
}

/** `YYYY-MM-DD hh:mm:ss` in UTC, the format ClickHouse DateTime parameters expect. */
export function toClickHouseDateTime(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}
