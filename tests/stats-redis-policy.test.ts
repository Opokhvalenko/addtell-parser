import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import {
  isOpenRange,
  isStatRowsFor,
  LATE_EVENT_MARGIN_MS,
  openFreshnessMs,
  REDIS_OPEN_FRESH_MS,
  statsRedisPolicy,
} from "../src/modules/analytics/redis-values.js";
import { statsCacheKey } from "../src/modules/analytics/service.js";
import { TOTAL_COLUMNS } from "../src/modules/analytics/stats-keys.js";
import { parseStatsQuery } from "../src/modules/analytics/stats-query.js";
import { TINYBIRD_TIMEOUT_MS } from "../src/modules/analytics/store.js";
import type { StatRow } from "../src/modules/analytics/types.js";

/**
 * The Redis freshness of a stats result: short while new events can still fall into its range
 * («open»), the long one once the range has ended. Decided from the time the rows were loaded.
 */
const LONG_FRESH_MS = 1_800_000;
const OPEN_FRESH_MS = 300_000;
const MINUTE_MS = 60_000;
/** `ANALYTICS_FLUSH_MS` on Render (README «Tinybird»): the longest flush in use. */
const RENDER_FLUSH_MS = 10_000;
const DAY_MS = 86_400_000;
const DAY = "2026-12-20";
const query = parseStatsQuery({ from: DAY, to: DAY });
/** The range end: midnight UTC after DAY. */
const END = query.toExclusive.getTime();
const ROWS: StatRow[] = [{ day: DAY, count: 3 }];

describe("open range", () => {
  test("the range end is midnight UTC after the last day", () => {
    assert.equal(END, Date.parse("2026-12-21T00:00:00.000Z"), "toExclusive = to + 1 day");
  });

  test("open until the end plus the late-event margin, closed from that ms on", () => {
    assert.equal(isOpenRange(query, END - 1), true, "loaded before the end");
    assert.equal(isOpenRange(query, END), true, "loaded at the end: late events still arrive");
    assert.equal(isOpenRange(query, END + LATE_EVENT_MARGIN_MS - 1), true, "1 ms inside margin");
    assert.equal(isOpenRange(query, END + LATE_EVENT_MARGIN_MS), false, "at the margin: closed");
  });

  test("a multi-day range is open by its last day, not its first", () => {
    const week = parseStatsQuery({ from: "2026-12-14", to: DAY });
    assert.equal(isOpenRange(week, END - MINUTE_MS), true, "loaded on the last day");
    assert.equal(isOpenRange(week, END + DAY_MS), false, "loaded a day after the last day");
  });

  test("the margin covers the prod flush and one Tinybird read (`at` = when the load ends)", () => {
    assert.ok(
      LATE_EVENT_MARGIN_MS > RENDER_FLUSH_MS + TINYBIRD_TIMEOUT_MS,
      `margin ${LATE_EVENT_MARGIN_MS} ms must exceed flush ${RENDER_FLUSH_MS} + read ${TINYBIRD_TIMEOUT_MS} ms`,
    );
  });
});

describe("open freshness", () => {
  test("clamped by REDIS_CACHE_FRESH_MS: a lower long freshness wins", () => {
    assert.equal(openFreshnessMs(LONG_FRESH_MS), REDIS_OPEN_FRESH_MS);
    assert.equal(openFreshnessMs(MINUTE_MS), MINUTE_MS);
    assert.equal(openFreshnessMs(REDIS_OPEN_FRESH_MS), REDIS_OPEN_FRESH_MS);
  });
});

describe("statsRedisPolicy", () => {
  const freshness = { freshMs: LONG_FRESH_MS, openFreshMs: OPEN_FRESH_MS };

  const policy = statsRedisPolicy(query, freshness);

  test("freshness follows the load time only: rows loaded before the end stay short-lived", () => {
    const freshMs = policy.freshMs;
    assert.ok(freshMs, "the policy sets freshMs");
    assert.equal(freshMs(END - 2 * MINUTE_MS), OPEN_FRESH_MS, "loaded 2 min before the end");
    assert.equal(freshMs(END + LATE_EVENT_MARGIN_MS - 1), OPEN_FRESH_MS, "inside the margin");
    assert.equal(freshMs(END + LATE_EVENT_MARGIN_MS), LONG_FRESH_MS, "loaded after the margin");
  });

  test("an empty result is kept only if it was loaded after the range closed", () => {
    const keep = policy.keep;
    assert.ok(keep, "the policy sets keep");
    assert.equal(keep([], END - MINUTE_MS), false, "open: an empty result is not written");
    assert.equal(keep([], END + LATE_EVENT_MARGIN_MS - 1), false, "inside the margin: open");
    assert.equal(keep([], END + LATE_EVENT_MARGIN_MS), true, "closed: an empty result is final");
  });

  test("rows are always kept, open or closed", () => {
    assert.equal(policy.keep?.(ROWS, END - MINUTE_MS), true, "open range with rows");
    assert.equal(policy.keep?.(ROWS, END + DAY_MS), true, "closed range with rows");
  });
});

describe("stats values in Redis: pages and keys", () => {
  const paged = parseStatsQuery({ from: DAY, to: DAY, page: 1, pageSize: 2 });
  const totals = {
    [TOTAL_COLUMNS.rows]: 3,
    [TOTAL_COLUMNS.count]: 9,
    [TOTAL_COLUMNS.wins]: 2,
    [TOTAL_COLUMNS.bids]: 2,
    [TOTAL_COLUMNS.cpmSum]: 2.5,
  };
  const row = { day: DAY, count: 4 };

  test("a page's rows are kept only with every total column, each a number", () => {
    const check = isStatRowsFor(paged);
    assert.equal(check([{ ...row, ...totals }]), true);
    assert.equal(check([row]), false, "no total columns");
    assert.equal(check([{ ...row, ...totals, [TOTAL_COLUMNS.wins]: null }]), false, "null total");
    assert.equal(check([{ ...row, ...totals, [TOTAL_COLUMNS.count]: "9" }]), false, "text total");
    assert.equal(check([{ ...row, ...totals, [TOTAL_COLUMNS.bids]: -1 }]), false, "negative");
  });

  test("old-mode rows with total columns are not old-mode rows", () => {
    const old = parseStatsQuery({ from: DAY, to: DAY });
    assert.equal(isStatRowsFor(old)([row]), true);
    assert.equal(isStatRowsFor(old)([{ ...row, ...totals }]), false);
  });

  test("a change of any one filter or of the page changes the cache key", () => {
    const base = { from: DAY, to: DAY, page: 2 };
    const key = statsCacheKey(parseStatsQuery(base));
    for (const change of [
      { event: "bidWon" },
      { adapter: "adtell" },
      { creativeId: "c1" },
      { cpmMin: 1 },
      { cpmMax: 1 },
      { page: 3 },
      { pageSize: 50 },
    ]) {
      assert.notEqual(
        statsCacheKey(parseStatsQuery({ ...base, ...change })),
        key,
        JSON.stringify(change),
      );
    }
  });
});
