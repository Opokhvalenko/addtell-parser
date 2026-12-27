import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { summaryStatsRequest } from "../src/modules/analytics/service.js";
import type { StatsRequest } from "../src/modules/analytics/stats-keys.js";
import { clickhouseStatsQuery } from "../src/modules/analytics/stats-sql.js";
import { HOSTILE_ID } from "./fixtures/stats-events.js";

const TABLE = "`analytics_events`";
const OLD: StatsRequest = {
  from: new Date("2026-12-20T00:00:00Z"),
  toExclusive: new Date("2026-12-27T00:00:00Z"),
  groupBy: ["day"],
  metrics: ["count"],
  limit: 100,
};
const CENTS = "floor(cpm * 100 + 0.5) / 100";
const count = (text: string, part: string) => text.split(part).length - 1;

describe("clickhouseStatsQuery", () => {
  test("the old mode and the summary have no window functions and no offset", () => {
    for (const q of [
      OLD,
      summaryStatsRequest({
        from: OLD.from,
        toExclusive: OLD.toExclusive,
        fromDay: "2026-12-20",
        toDay: "2026-12-26",
      }),
    ]) {
      const { sql, params } = clickhouseStatsQuery(q, TABLE);
      assert.doesNotMatch(sql, /OVER|OFFSET/);
      assert.equal(Object.hasOwn(params, "offset"), false);
    }
  });

  test("paged mode: window totals over all rows, offset (page - 1) × page size", () => {
    const { sql, params } = clickhouseStatsQuery({ ...OLD, page: 3, limit: 10 }, TABLE);
    assert.match(sql, /count\(\) OVER \(\) AS total_rows/);
    for (const [metric, total] of [
      ["count", "count"],
      ["wins", "wins"],
      ["bids", "bids"],
      ["cpmSum", "cpm_sum"],
    ]) {
      assert.match(
        sql,
        new RegExp(`sum\\(m_${metric}\\) OVER \\(\\) AS total_${total}\\b`),
        metric,
      );
    }
    assert.match(sql, /LIMIT \{limit:UInt32\} OFFSET \{offset:UInt32\}/);
    assert.deepEqual([params.limit, params.offset], [10, 20]);
  });

  test("slices get internal aliases inside and their names outside, ordered by every key", () => {
    const { sql } = clickhouseStatsQuery(
      { ...OLD, groupBy: ["cpm", "hour", "creativeId"], metrics: ["cpmAvg"] },
      TABLE,
    );
    assert.match(sql, new RegExp(`${CENTS.replace(/[()*+/]/g, "\\$&")} AS g_cpm`));
    assert.match(sql, /formatDateTime\(ts, '%Y-%m-%dT%H:00Z', 'UTC'\) AS g_hour/);
    assert.match(sql, /creativeId AS g_creativeId/);
    assert.match(
      sql,
      /g_cpm AS cpm, g_hour AS hour, g_creativeId AS creativeId, m_cpmAvg AS cpmAvg/,
    );
    assert.match(sql, /GROUP BY g_cpm, g_hour, g_creativeId/);
    assert.match(sql, /ORDER BY g_cpm, g_hour, g_creativeId/);
  });

  test("filters are parameters only: a hostile value never reaches the SQL text", () => {
    const { sql, params } = clickhouseStatsQuery(
      { ...OLD, adapter: HOSTILE_ID, creativeId: HOSTILE_ID, cpmMin: 0.5, cpmMax: 5 },
      TABLE,
    );
    assert.equal(sql.includes(HOSTILE_ID), false);
    assert.match(sql, /AND adapter = \{adapter:String\}/);
    assert.match(sql, /AND creativeId = \{creativeId:String\}/);
    assert.deepEqual(
      [params.adapter, params.creativeId, params.cpmMin, params.cpmMax],
      [HOSTILE_ID, HOSTILE_ID, 0.5, 5],
    );
  });

  test("the CPM bounds are inclusive, on the CPM rounded to cents like the cpm slice", () => {
    const { sql } = clickhouseStatsQuery({ ...OLD, groupBy: ["cpm"], cpmMin: 0, cpmMax: 1 }, TABLE);
    assert.ok(sql.includes(`AND ${CENTS} >= {cpmMin:Float64}`), sql);
    assert.ok(sql.includes(`AND ${CENTS} <= {cpmMax:Float64}`), sql);
    assert.equal(count(sql, CENTS), 3, sql);
  });

  test("no filter → no filter clause and no filter parameter", () => {
    const { sql, params } = clickhouseStatsQuery(OLD, TABLE);
    assert.doesNotMatch(sql, /adapter =|creativeId =|cpmMin|cpmMax|event IN \{/);
    assert.deepEqual(Object.keys(params).sort(), ["from", "limit", "to"]);
  });

  test("a row's cpmAvg is the average of win CPMs; totals carry the win CPM sum", () => {
    const { sql } = clickhouseStatsQuery({ ...OLD, page: 1, metrics: ["cpmAvg"] }, TABLE);
    assert.match(sql, /avgIf\(cpm, event IN \('bidWon','win'\)\) AS m_cpmAvg/);
    assert.match(sql, /sumIf\(cpm, event IN \('bidWon','win'\)\) AS m_cpmSum/);
  });
});
