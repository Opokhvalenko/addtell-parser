import type { IncomingEvent } from "../../src/modules/analytics/schemas.js";

/** A creative id that breaks naive SQL or escaped-text encoding: backslash, quote, tab, newline. */
export const HOSTILE_ID = "a\\b'c\td\ne";

/**
 * Stored events of one UTC day, with the minute each was stored at. CPMs 1.2345 and 0.125 are not
 * in whole cents: 0.125 is where rounding half up (0.13) and half to even (0.12) differ.
 */
export const STATS_EVENTS: ReadonlyArray<{ at: string; event: IncomingEvent }> = [
  { at: "10:00", event: { event: "pageLoad" } },
  { at: "10:05", event: { event: "bidResponse", adapter: "prebid", creativeId: "a", cpm: 1.2345 } },
  { at: "10:06", event: { event: "bidWon", adapter: "prebid", creativeId: "a", cpm: 1.2345 } },
  { at: "10:30", event: { event: "bidWon", adapter: "adtell", creativeId: "крео-1", cpm: 0.125 } },
  { at: "11:10", event: { event: "bidWon", adapter: "adtell", creativeId: "крео-1", cpm: 0.125 } },
  { at: "11:20", event: { event: "bidWon", adapter: "adtell", creativeId: HOSTILE_ID, cpm: 2 } },
  { at: "11:40", event: { event: "bidRequested", adapter: "prebid" } },
  { at: "11:50", event: { event: "bidWon", adapter: "prebid", creativeId: "=SUM(A1)", cpm: 3 } },
];

/** `groupBy=hour,adapter&metrics=count,wins,bids,cpmAvg` over `STATS_EVENTS`, in answer order. */
export function hourAdapterRows(day: string) {
  return [
    { hour: `${day}T10:00Z`, adapter: "", count: 1, wins: 0, bids: 0, cpmAvg: null },
    { hour: `${day}T10:00Z`, adapter: "adtell", count: 1, wins: 1, bids: 1, cpmAvg: 0.125 },
    { hour: `${day}T10:00Z`, adapter: "prebid", count: 2, wins: 1, bids: 1, cpmAvg: 1.2345 },
    { hour: `${day}T11:00Z`, adapter: "adtell", count: 2, wins: 2, bids: 2, cpmAvg: 1.0625 },
    { hour: `${day}T11:00Z`, adapter: "prebid", count: 2, wins: 1, bids: 0, cpmAvg: 3 },
  ];
}

/** Win CPMs of `STATS_EVENTS`: the total `cpmAvg` is their sum over their number. */
export const WIN_CPMS = [1.2345, 0.125, 0.125, 2, 3];

/** `groupBy=cpm&metrics=count`: the CPM rounded half up to cents, no price counted as 0. */
export const CPM_ROWS = [
  { cpm: 0, count: 2 },
  { cpm: 0.13, count: 2 },
  { cpm: 1.23, count: 2 },
  { cpm: 2, count: 1 },
  { cpm: 3, count: 1 },
];

/** `groupBy=creativeId&metrics=count`: byte order, so ASCII before Cyrillic, "" first. */
export const CREATIVE_ROWS = [
  { creativeId: "", count: 2 },
  { creativeId: "=SUM(A1)", count: 1 },
  { creativeId: "a", count: 2 },
  { creativeId: HOSTILE_ID, count: 1 },
  { creativeId: "крео-1", count: 2 },
];
