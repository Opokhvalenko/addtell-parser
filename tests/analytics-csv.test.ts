import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { exportColumns, exportFileName, statsToCsv } from "../src/modules/analytics/csv.js";
import { InvalidStatsQueryError, parseStatsQuery } from "../src/modules/analytics/stats-query.js";

const COLUMNS = ["day", "adapter", "count", "cpmAvg"];
const CRLF = "\r\n";

/** The one data line written for an `adapter` value. */
function adapterCell(adapter: string): string {
  const csv = statsToCsv([{ adapter }], ["adapter"]);
  return csv.split(CRLF)[1] ?? "";
}

describe("statsToCsv", () => {
  test("writes the header, then one CRLF-separated line per row in the given column order", () => {
    const rows = [
      // Keys in another order than the columns: the columns decide
      { cpmAvg: 1.25, count: 3, adapter: "appnexus", day: "2026-12-14" },
      { day: "2026-12-15", adapter: "rubicon", count: 10, cpmAvg: null },
    ];
    assert.equal(
      statsToCsv(rows, COLUMNS),
      ["day,adapter,count,cpmAvg", "2026-12-14,appnexus,3,1.25", "2026-12-15,rubicon,10,"].join(
        CRLF,
      ),
    );
  });

  test("no rows → the header row only, without a line end", () => {
    assert.equal(statsToCsv([], COLUMNS), "day,adapter,count,cpmAvg");
  });

  test("a missing or null value is an empty cell", () => {
    assert.equal(
      statsToCsv([{ day: "2026-12-14" }], ["day", "count"]).split(CRLF)[1],
      "2026-12-14,",
    );
  });

  test("numbers are written as they are; a negative number is not prefixed", () => {
    assert.equal(statsToCsv([{ a: -1, b: 0.1 }], ["a", "b"]).split(CRLF)[1], "-1,0.1");
  });

  for (const start of ["=", "+", "-", "@"]) {
    test(`a text cell starting with "${start}" gets a leading apostrophe`, () => {
      assert.equal(adapterCell(`${start}1+1`), `'${start}1+1`);
    });
  }

  test("a text cell starting with a tab gets a leading apostrophe", () => {
    assert.equal(adapterCell("\tx"), "'\tx");
  });

  test("a text cell starting with CR gets an apostrophe and quotes", () => {
    assert.equal(adapterCell("\rx"), `"'\rx"`);
  });

  test("a formula inside the text is left alone", () => {
    assert.equal(adapterCell("a=1"), "a=1");
  });

  test("comma, quote and line breaks are quoted, with quotes doubled", () => {
    assert.equal(adapterCell("a,b"), `"a,b"`);
    assert.equal(adapterCell('a"b'), `"a""b"`);
    assert.equal(adapterCell("a\nb"), `"a\nb"`);
    assert.equal(adapterCell("a\rb"), `"a\rb"`);
  });

  test("a formula with quotes is prefixed and quoted", () => {
    assert.equal(adapterCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
  });

  test("NUL, other control characters and DEL become U+FFFD", () => {
    assert.equal(adapterCell("a\u0000b"), "a�b");
    assert.equal(adapterCell("a\u0001b\u001Fc"), "a�b�c");
    assert.equal(adapterCell("a\u007Fb"), "a�b");
  });

  test("a lone surrogate becomes U+FFFD; a pair stays", () => {
    assert.equal(adapterCell("a\uD800b"), "a�b");
    assert.equal(adapterCell("ad🙂"), "ad🙂");
  });

  test("Cyrillic text stays as it is", () => {
    assert.equal(adapterCell("адаптер"), "адаптер");
  });

  test("the header cells follow the same rules", () => {
    assert.equal(statsToCsv([], ["=x", "a,b"]), `'=x,"a,b"`);
  });
});

describe("exportColumns", () => {
  test("group keys first, then metrics, each in request order", () => {
    assert.deepEqual(exportColumns({ groupBy: ["event", "day"], metrics: ["wins", "count"] }), [
      "event",
      "day",
      "wins",
      "count",
    ]);
  });

  test("absent key lists → the parsed default `day,count`", () => {
    const q = parseStatsQuery({ from: "2026-12-14", to: "2026-12-14" });
    assert.deepEqual(exportColumns(q), ["day", "count"]);
  });
});

describe("parseStatsQuery key lists", () => {
  const DAY = "2026-12-14";
  const GROUP_MESSAGE =
    "groupBy must be a comma-separated list of: day, hour, event, adapter, creativeId, cpm";
  const METRIC_MESSAGE = "metrics must be a comma-separated list of: count, wins, bids, cpmAvg";
  const parse = (keys: { groupBy?: string; metrics?: string }, from = DAY) =>
    parseStatsQuery({ from, to: DAY, ...keys });
  /** The thrown message, so a test also proves the input is not echoed. */
  const messageOf = (run: () => unknown): string => {
    try {
      run();
    } catch (error: unknown) {
      assert.ok(error instanceof InvalidStatsQueryError, "throws InvalidStatsQueryError");
      return error.message;
    }
    assert.fail("expected InvalidStatsQueryError");
  };

  for (const groupBy of ["foo", "Day", "day,foo", "day, foo", "__proto__", "constructor"]) {
    test(`groupBy=${JSON.stringify(groupBy)} → 400 listing the group keys`, () => {
      assert.equal(
        messageOf(() => parse({ groupBy })),
        GROUP_MESSAGE,
      );
    });
  }

  for (const metrics of ["bar", "Count", "count,bar"]) {
    test(`metrics=${JSON.stringify(metrics)} → 400 listing the metrics`, () => {
      assert.equal(
        messageOf(() => parse({ metrics })),
        METRIC_MESSAGE,
      );
    });
  }

  test("an unknown group is reported before an unknown metric", () => {
    assert.equal(
      messageOf(() => parse({ groupBy: "foo", metrics: "bar" })),
      GROUP_MESSAGE,
    );
  });

  test("a bad date is reported before an unknown key", () => {
    assert.match(
      messageOf(() => parse({ groupBy: "foo" }, "2026-02-30")),
      /real dates/,
    );
  });

  for (const empty of ["", ",", " ", " , "]) {
    test(`empty list ${JSON.stringify(empty)} → the defaults`, () => {
      const q = parse({ groupBy: empty, metrics: empty });
      assert.deepEqual(q.groupBy, ["day"]);
      assert.deepEqual(q.metrics, ["count"]);
    });
  }

  test("spaces and empty parts are skipped, duplicates merged, order kept", () => {
    const q = parse({ groupBy: " event ,, day , event ", metrics: "wins,count,wins" });
    assert.deepEqual(q.groupBy, ["event", "day"]);
    assert.deepEqual(q.metrics, ["wins", "count"]);
  });
});

describe("exportFileName", () => {
  test("uses the parsed first and last day", () => {
    const q = parseStatsQuery({ from: "2026-12-01", to: "2026-12-14" });
    assert.equal(exportFileName(q), "stats_2026-12-01_2026-12-14.csv");
  });

  test("one day → the same day twice", () => {
    const q = parseStatsQuery({ from: "2026-02-28", to: "2026-02-28" });
    assert.equal(exportFileName(q), "stats_2026-02-28_2026-02-28.csv");
  });
});
