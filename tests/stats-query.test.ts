import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import type { StatsQueryString } from "../src/modules/analytics/schemas.js";
import { InvalidStatsQueryError, parseStatsQuery } from "../src/modules/analytics/stats-query.js";

const BASE: StatsQueryString = { from: "2026-12-20", to: "2026-12-26" };

const refuses = (q: Partial<StatsQueryString>) =>
  assert.throws(() => parseStatsQuery({ ...BASE, ...q }), InvalidStatsQueryError);

describe("parseStatsQuery: mode", () => {
  test("no paging key is the old mode: limit 100 by default, no page", () => {
    const q = parseStatsQuery(BASE);
    assert.equal(q.limit, 100);
    assert.equal(Object.hasOwn(q, "page"), false);
  });

  test("today's dashboard query (limit=100) stays in the old mode", () => {
    const q = parseStatsQuery({ ...BASE, groupBy: "day", metrics: "count", limit: 100 });
    assert.equal(Object.hasOwn(q, "page"), false);
    assert.equal(q.limit, 100);
  });

  test("page alone or pageSize alone is the paged mode: page 1, page size 100 by default", () => {
    assert.deepEqual(
      [parseStatsQuery({ ...BASE, page: 3 }), parseStatsQuery({ ...BASE, pageSize: 5 })].map(
        (q) => [q.page, q.limit],
      ),
      [
        [3, 100],
        [1, 5],
      ],
    );
  });

  test("limit together with page or pageSize is refused", () => {
    refuses({ limit: 10, page: 1 });
    refuses({ limit: 10, pageSize: 10 });
  });

  test("page × pageSize may reach 100 000 rows, not pass them", () => {
    assert.equal(parseStatsQuery({ ...BASE, page: 100, pageSize: 1000 }).page, 100);
    assert.equal(parseStatsQuery({ ...BASE, page: 10_000, pageSize: 10 }).page, 10_000);
    refuses({ page: 101, pageSize: 1000 });
    refuses({ page: 10_000, pageSize: 11 });
  });
});

describe("parseStatsQuery: keys and filters", () => {
  test("the new slices are accepted, in the order given, duplicates removed", () => {
    const q = parseStatsQuery({ ...BASE, groupBy: "cpm,hour,creativeId,hour,day,event,adapter" });
    assert.deepEqual(q.groupBy, ["cpm", "hour", "creativeId", "day", "event", "adapter"]);
  });

  test("an unknown slice name is still refused (case-sensitive)", () => {
    refuses({ groupBy: "Hour" });
    refuses({ groupBy: "minute" });
  });

  test("event maps to the events list; adapter, creativeId and the CPM bounds are kept", () => {
    const q = parseStatsQuery({
      ...BASE,
      event: "bidWon",
      adapter: "adtell",
      creativeId: "крео-1",
      cpmMin: 0.5,
      cpmMax: 5,
    });
    assert.deepEqual(
      [q.events, q.adapter, q.creativeId, q.cpmMin, q.cpmMax],
      [["bidWon"], "adtell", "крео-1", 0.5, 5],
    );
  });

  test("no filter in the query → no filter in the request", () => {
    const q = parseStatsQuery(BASE);
    for (const key of ["events", "adapter", "creativeId", "cpmMin", "cpmMax"]) {
      assert.equal(Object.hasOwn(q, key), false, key);
    }
  });

  test("cpmMin above cpmMax is refused; equal bounds select one price", () => {
    refuses({ cpmMin: 2, cpmMax: 1 });
    const q = parseStatsQuery({ ...BASE, cpmMin: 0.13, cpmMax: 0.13 });
    assert.deepEqual([q.cpmMin, q.cpmMax], [0.13, 0.13]);
  });

  test("a number that is not finite is refused, for every number key", () => {
    for (const value of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      for (const key of ["cpmMin", "cpmMax", "limit", "page", "pageSize"] as const) {
        assert.throws(
          () => parseStatsQuery({ ...BASE, [key]: value }),
          (error: unknown) =>
            error instanceof InvalidStatsQueryError && !/Infinity/.test(error.message),
          `${key}=${value}`,
        );
      }
    }
  });

  test("a refusal names the rule, never the value sent", () => {
    assert.throws(
      () => parseStatsQuery({ ...BASE, cpmMin: 7.77, cpmMax: 1.11 }),
      (error: unknown) =>
        error instanceof InvalidStatsQueryError && !/7\.77|1\.11/.test(error.message),
    );
  });
});
