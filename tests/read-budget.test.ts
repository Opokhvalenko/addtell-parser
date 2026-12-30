import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import {
  ClientShareExceededError,
  createReadBudget,
  ReadBudgetExceededError,
} from "../src/modules/analytics/read-budget.js";
import { isWorthKeeping, readFailureLevel } from "../src/modules/analytics/service.js";
import { TinybirdHttpError, TinybirdRateLimitedError } from "../src/modules/analytics/store.js";

/** A clock the test moves by hand. */
function clock(iso: string) {
  let now = Date.parse(iso);
  return {
    now: () => now,
    set: (next: string) => {
      now = Date.parse(next);
    },
  };
}

describe("read budget", () => {
  test("allows exactly the share's reads in a day, then refuses with the share named", () => {
    const time = clock("2026-12-14T08:00:00Z");
    const budget = createReadBudget({ summary: 2, stats: 3 }, time.now);
    for (let i = 0; i < 3; i += 1) budget.take("stats");
    assert.throws(
      () => budget.take("stats"),
      (error: unknown) => error instanceof ReadBudgetExceededError && error.share === "stats",
    );
    assert.equal(budget.used("stats"), 3);
  });

  test("a spent stats share leaves the summary share intact", () => {
    const budget = createReadBudget({ summary: 2, stats: 1 });
    budget.take("stats");
    assert.throws(() => budget.take("stats"), ReadBudgetExceededError);
    budget.take("summary");
    budget.take("summary");
    assert.equal(budget.used("summary"), 2);
  });

  test("a new UTC day starts from zero; the last second of the day does not", () => {
    const time = clock("2026-12-14T23:59:59Z");
    const budget = createReadBudget({ summary: 1, stats: 1 }, time.now);
    budget.take("summary");
    assert.throws(() => budget.take("summary"), ReadBudgetExceededError);

    time.set("2026-12-15T00:00:00Z");
    assert.equal(budget.used("summary"), 0);
    budget.take("summary");
    assert.throws(() => budget.take("summary"), ReadBudgetExceededError);
  });

  test("UTC, not local time: 01:00 in Kyiv is still the previous UTC day", () => {
    const time = clock("2026-12-14T12:00:00Z");
    const budget = createReadBudget({ summary: 1, stats: 1 }, time.now);
    budget.take("stats");
    time.set("2026-12-15T01:00:00+02:00");
    assert.throws(() => budget.take("stats"), ReadBudgetExceededError);
  });

  test("one client gets at most a third of the day, and the error does not name it", () => {
    const time = clock("2026-12-14T08:00:00Z");
    const budget = createReadBudget({ summary: 1, stats: 7 }, time.now);
    budget.take("stats", "8.8.8.8");
    budget.take("stats", "8.8.8.8");
    assert.throws(
      () => budget.take("stats", "8.8.8.8"),
      (error: unknown) =>
        error instanceof ClientShareExceededError &&
        error.share === "stats" &&
        !error.message.includes("8.8.8.8"),
    );
    assert.equal(budget.used("stats"), 2, "a refused read is not counted");
    budget.take("stats", "9.9.9.9");

    time.set("2026-12-15T00:00:00Z");
    budget.take("stats", "8.8.8.8");
    assert.equal(budget.used("stats"), 1);
  });

  test("clients under their share still share the day's total", () => {
    const budget = createReadBudget({ summary: 1, stats: 6 });
    for (const client of ["a", "b", "c"]) {
      budget.take("stats", client);
      budget.take("stats", client);
    }
    assert.throws(
      () => budget.take("stats", "d"),
      (error: unknown) =>
        error instanceof ReadBudgetExceededError && !(error instanceof ClientShareExceededError),
    );
  });

  test("a budget of 1 still lets one client read", () => {
    const budget = createReadBudget({ summary: 1, stats: 1 });
    budget.take("stats", "a");
    assert.equal(budget.used("stats"), 1);
  });

  test("a NaN limit refuses instead of allowing every read", () => {
    const budget = createReadBudget({ summary: Number.NaN, stats: 1 });
    assert.throws(() => budget.take("summary"), ReadBudgetExceededError);
  });

  test("a share of 0 refuses every read", () => {
    const budget = createReadBudget({ summary: 0, stats: 0 });
    assert.throws(() => budget.take("summary"), ReadBudgetExceededError);
    assert.equal(budget.used("summary"), 0);
  });
});

describe("isWorthKeeping", () => {
  test("a refused read is not kept in a cache, any other failure is", () => {
    assert.equal(isWorthKeeping(new ReadBudgetExceededError("stats")), false);
    assert.equal(isWorthKeeping(new Error("tinybird stats: HTTP 500")), true);
    // Tinybird's own 429 reached Tinybird and counted: retrying at once would spend another
    assert.equal(isWorthKeeping(new TinybirdRateLimitedError("stats")), true);
  });
});

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_SERVER_ERROR = 500;

describe("readFailureLevel", () => {
  test("a spent budget, ours or Tinybird's, is a warning whatever an outage is", () => {
    for (const outage of ["warn", "error"] as const) {
      assert.equal(readFailureLevel(new ReadBudgetExceededError("summary"), outage), "warn");
      assert.equal(readFailureLevel(new TinybirdRateLimitedError("summary"), outage), "warn");
    }
  });

  test("a refused token is an error even where an outage is a warning", () => {
    for (const status of [HTTP_UNAUTHORIZED, HTTP_FORBIDDEN]) {
      assert.equal(readFailureLevel(new TinybirdHttpError("stats", status), "warn"), "error");
    }
  });

  test("any other failure is logged at the level given for an outage", () => {
    for (const outage of ["warn", "error"] as const) {
      assert.equal(
        readFailureLevel(new TinybirdHttpError("stats", HTTP_SERVER_ERROR), outage),
        outage,
      );
      assert.equal(
        readFailureLevel(new TinybirdHttpError("stats", HTTP_NOT_FOUND), outage),
        outage,
      );
      assert.equal(readFailureLevel(new Error("unexpected answer"), outage), outage);
    }
  });
});

describe("TinybirdRateLimitedError", () => {
  test("says Tinybird refused the read, not that our budget is spent", () => {
    const err = new TinybirdRateLimitedError("stats");
    assert.match(err.message, /tinybird refused a stats read: HTTP 429/);
    assert.doesNotMatch(err.message, /budget/);
    assert.equal(err.share, "stats");
    assert.match(
      new ReadBudgetExceededError("stats").message,
      /stats read budget for today is spent/,
    );
  });
});
