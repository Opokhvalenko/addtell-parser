/**
 * The stats export as CSV (RFC 4180: CRLF, `"` doubled inside quoted cells). Text cells come
 * from the public ingest, so a cell that a spreadsheet would run as a formula is neutralised.
 * Pure: the route adds the BOM and the headers.
 */

import { LONE_SURROGATE } from "../../utils/unicode.js";
import type { StatsRequest } from "./store.js";
import { REPLACEMENT_CHAR } from "./text.js";
import type { StatRow } from "./types.js";

/** Leading characters that make Excel/Sheets treat a cell as a formula (= FE `utils/csv.ts`). */
const FORMULA_START = /^[=+\-@\t\r]/;
const NEEDS_QUOTES = /[",\n\r]/;
const LINE_END = "\r\n";
const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const FIRST_PRINTABLE = 0x20;
const DEL = 0x7f;

/** C0 controls other than tab, LF and CR, and DEL: no meaning in a cell, and NUL breaks readers. */
function isStrayControl(code: number): boolean {
  if (code === TAB || code === LF || code === CR) return false;
  return code < FIRST_PRINTABLE || code === DEL;
}

/**
 * Runs after lone surrogates are replaced, so `charCodeAt(0)` of a char is its code point's
 * first unit and never a control. C1 controls and U+2028/9 stay: readers show them as text.
 */
function replaceStrayControls(text: string): string {
  let out = "";
  for (const char of text) {
    out += isStrayControl(char.charCodeAt(0)) ? REPLACEMENT_CHAR : char;
  }
  return out;
}

function cell(value: StatRow[string] | undefined): string {
  if (value == null) return "";
  if (typeof value === "number") return String(value);
  const clean = replaceStrayControls(value.replace(LONE_SURROGATE, REPLACEMENT_CHAR));
  const safe = FORMULA_START.test(clean) ? `'${clean}` : clean;
  return NEEDS_QUOTES.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** The CSV columns: the group keys, then the metrics, in the order the request gives them. */
export function exportColumns(q: Pick<StatsRequest, "groupBy" | "metrics">): string[] {
  return [...q.groupBy, ...q.metrics];
}

/** Header row, then one line per row; no rows → the header row only. */
export function statsToCsv(rows: readonly StatRow[], columns: readonly string[]): string {
  const lines = rows.map((row) => columns.map((c) => cell(row[c])).join(","));
  return [columns.map(cell).join(","), ...lines].join(LINE_END);
}

const isoDay = (d: Date): string => d.toISOString().slice(0, 10);

/** `stats_<from>_<to>.csv` from the parsed request (never the raw query); `to` is inclusive. */
export function exportFileName(q: Pick<StatsRequest, "from" | "toExclusive">): string {
  const lastDay = new Date(q.toExclusive.getTime() - 1);
  return `stats_${isoDay(q.from)}_${isoDay(lastDay)}.csv`;
}
