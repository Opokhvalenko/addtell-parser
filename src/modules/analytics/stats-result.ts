import { type MetricKey, type StatsRequest, TOTAL_COLUMNS } from "./stats-keys.js";
import type { StatRow } from "./types.js";

/** The paged answer of `/stats`. */
export type StatsPage = {
  rows: StatRow[];
  page: number;
  pageSize: number;
  totalRows: number;
  totals: Partial<Record<MetricKey, number | null>>;
};

const TOTAL_NAMES: ReadonlySet<string> = new Set(Object.values(TOTAL_COLUMNS));

/**
 * Splits the store rows of a page into the page rows and the totals they carry. `totalsFrom`
 * holds the rows the totals are read from: the page itself, or the first page when this one is
 * past the end. No row there means no matching row at all: zero totals, `null` average.
 */
export function toStatsPage(
  q: StatsRequest & { page: number },
  rows: readonly StatRow[],
  totalsFrom: readonly StatRow[],
): StatsPage {
  const first = totalsFrom[0];
  const total = (column: string): number => (first ? totalOf(first[column]) : 0);
  const wins = total(TOTAL_COLUMNS.wins);
  const sums: Record<MetricKey, number | null> = {
    count: total(TOTAL_COLUMNS.count),
    wins,
    bids: total(TOTAL_COLUMNS.bids),
    // The average over all winning events, not the average of the rows' averages
    cpmAvg: wins > 0 ? total(TOTAL_COLUMNS.cpmSum) / wins : null,
  };
  return {
    rows: rows.map((row) =>
      Object.fromEntries(Object.entries(row).filter(([key]) => !TOTAL_NAMES.has(key))),
    ),
    page: q.page,
    pageSize: q.limit,
    totalRows: total(TOTAL_COLUMNS.rows),
    totals: Object.fromEntries(q.metrics.map((m) => [m, sums[m]])),
  };
}

/** A total from the store; anything else is an error, never shown as «0». */
function totalOf(value: StatRow[string] | undefined): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  throw new Error("stats totals: unexpected answer");
}
