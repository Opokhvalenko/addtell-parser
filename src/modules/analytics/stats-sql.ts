import {
  BID_RESPONSE_EVENT,
  type GroupKey,
  type MetricKey,
  OWN_AD_SERVER_ADAPTER,
  type StatsRequest,
  TOTAL_COLUMNS,
} from "./stats-keys.js";

type QueryParam = string | number | string[];
type InnerMetric = MetricKey | "cpmSum";

const IS_WIN = "event IN ('bidWon','win')";
/** Cents, rounded half up: the same arithmetic as the Mongo pipeline (`round` rounds half to even). */
const CENTS = "floor(cpm * 100 + 0.5) / 100";

const GROUP_EXPRS: Record<GroupKey, string> = {
  day: "toDate(ts)",
  // `%M` is the month name in recent ClickHouse: the minutes are a literal `00`
  hour: "formatDateTime(ts, '%Y-%m-%dT%H:00Z', 'UTC')",
  event: "event",
  adapter: "adapter",
  creativeId: "creativeId",
  cpm: CENTS,
};

const METRIC_EXPRS: Record<InnerMetric, string> = {
  count: "count()",
  wins: `countIf(${IS_WIN})`,
  // Code constants, not input: safe in the text
  bids: `countIf(event = '${BID_RESPONSE_EVENT}' OR (${IS_WIN} AND adapter = '${OWN_AD_SERVER_ADAPTER}'))`,
  cpmAvg: `avgIf(cpm, ${IS_WIN})`,
  cpmSum: `sumIf(cpm, ${IS_WIN})`,
};

/** What a page's totals are summed from: every grouped row of the query, not the page. */
const TOTAL_EXPRS = [
  `count() OVER () AS ${TOTAL_COLUMNS.rows}`,
  `sum(m_count) OVER () AS ${TOTAL_COLUMNS.count}`,
  `sum(m_wins) OVER () AS ${TOTAL_COLUMNS.wins}`,
  `sum(m_bids) OVER () AS ${TOTAL_COLUMNS.bids}`,
  `sum(m_cpmSum) OVER () AS ${TOTAL_COLUMNS.cpmSum}`,
];
const TOTAL_INPUTS: readonly InnerMetric[] = ["count", "wins", "bids", "cpmSum"];

/**
 * The stats SELECT for ClickHouse SQL (the ClickHouse store and Tinybird's ClickHouse interface).
 * Slices and metrics get internal names (`g_cpm`, `m_count`) in the grouped query and their own
 * names outside it, so a slice never shadows the `cpm` column the filters and averages read.
 * Only the paged mode adds window functions; the old mode and the summary keep plain SQL.
 * Values go in `params`, never into the text; `table` is an escaped identifier.
 */
export function clickhouseStatsQuery(
  q: StatsRequest,
  table: string,
): { sql: string; params: Record<string, QueryParam> } {
  const paged = q.page !== undefined;
  const inner: InnerMetric[] = paged ? [...new Set([...q.metrics, ...TOTAL_INPUTS])] : q.metrics;
  const groups = q.groupBy.map((g) => `g_${g}`).join(", ");
  const outer = [
    ...q.groupBy.map((g) => `g_${g} AS ${g}`),
    ...q.metrics.map((m) => `m_${m} AS ${m}`),
    ...(paged ? TOTAL_EXPRS : []),
  ];
  const sql = `
    SELECT ${outer.join(", ")}
    FROM (
      SELECT ${[
        ...q.groupBy.map((g) => `${GROUP_EXPRS[g]} AS g_${g}`),
        ...inner.map((m) => `${METRIC_EXPRS[m]} AS m_${m}`),
      ].join(", ")}
      FROM ${table}
      WHERE ts >= {from:DateTime} AND ts < {to:DateTime}
      ${filterClauses(q).join("\n      ")}
      GROUP BY ${groups}
    )
    ORDER BY ${groups}
    LIMIT {limit:UInt32}${paged ? " OFFSET {offset:UInt32}" : ""}
  `;
  return {
    sql,
    params: {
      from: toClickHouseDateTime(q.from),
      to: toClickHouseDateTime(q.toExclusive),
      limit: q.limit,
      ...(paged ? { offset: ((q.page ?? 1) - 1) * q.limit } : {}),
      ...filterParams(q),
    },
  };
}

/** One `AND` line per filter the request has; the bounds use the `cpm` slice's rounding. */
function filterClauses(q: StatsRequest): string[] {
  return [
    q.events ? "AND event IN {events:Array(String)}" : "",
    q.adapter === undefined ? "" : "AND adapter = {adapter:String}",
    q.creativeId === undefined ? "" : "AND creativeId = {creativeId:String}",
    q.cpmMin === undefined ? "" : `AND ${CENTS} >= {cpmMin:Float64}`,
    q.cpmMax === undefined ? "" : `AND ${CENTS} <= {cpmMax:Float64}`,
  ].filter(Boolean);
}

function filterParams(q: StatsRequest): Record<string, QueryParam> {
  return {
    ...(q.events ? { events: [...q.events] } : {}),
    ...(q.adapter === undefined ? {} : { adapter: q.adapter }),
    ...(q.creativeId === undefined ? {} : { creativeId: q.creativeId }),
    ...(q.cpmMin === undefined ? {} : { cpmMin: q.cpmMin }),
    ...(q.cpmMax === undefined ? {} : { cpmMax: q.cpmMax }),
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
