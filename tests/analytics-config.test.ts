import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import {
  type AnalyticsConfig,
  checkAnalyticsConfig,
  MAX_ROW_BYTES,
  TINYBIRD_STORAGE_LIMIT_BYTES,
  worstCaseStoredBytes,
} from "../src/config/analytics.js";
import { EnvSchema } from "../src/config/schema.js";
import { ANALYTICS_EVENTS } from "../src/modules/analytics/schemas.js";
import { toRow } from "../src/modules/analytics/service.js";
import { closeTestApp, createTestAppWithEnv } from "./setup.js";

const SECRET = "p.secret-token-value";
const FIXED_COLUMN_BYTES = 8 + 8; // ts DateTime and cpm Float64, stored as numbers

const PASSING: AnalyticsConfig = {
  ANALYTICS_STORE: "tinybird",
  ANALYTICS_GLOBAL_EVENTS_PER_MINUTE: 200,
  TINYBIRD_API_URL: "https://api.tinybird.co",
  TINYBIRD_SQL_URL: "https://clickhouse.tinybird.co",
  TINYBIRD_APPEND_TOKEN: SECRET,
  TINYBIRD_READ_TOKEN: SECRET,
  TINYBIRD_DAILY_SUMMARY_READS: 300,
  TINYBIRD_DAILY_STATS_READS: 300,
};

/** A Tinybird setup that passes; each test breaks one thing. */
function tinybird(overrides: Partial<AnalyticsConfig> = {}): AnalyticsConfig {
  return { ...PASSING, ...overrides };
}

type TokenName = "TINYBIRD_APPEND_TOKEN" | "TINYBIRD_READ_TOKEN";

/** `config` with the tokens `names` unset. */
function without(config: AnalyticsConfig, ...names: TokenName[]): AnalyticsConfig {
  const copy = { ...config };
  for (const name of names) delete copy[name];
  return copy;
}

/** Asserts the check fails naming `name` and never shows a value it was given. */
function assertRefused(config: AnalyticsConfig, name: string, reason = /./) {
  assert.throws(
    () => checkAnalyticsConfig(config),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, new RegExp(name));
      assert.match(error.message, reason);
      assert.ok(!error.message.includes(SECRET), "the message shows a token");
      assert.ok(!error.message.includes("user:"), "the message shows URL credentials");
      return true;
    },
  );
}

describe("Tinybird settings", () => {
  const { properties } = EnvSchema;

  test("defaults: EU API and SQL hosts, 300 + 300 reads, 60 s stats cache, 20 stats a minute", () => {
    assert.deepEqual(properties.ANALYTICS_STORE.enum, ["mongo", "clickhouse", "tinybird"]);
    assert.equal(properties.TINYBIRD_API_URL.default, "https://api.tinybird.co");
    assert.equal(properties.TINYBIRD_SQL_URL.default, "https://clickhouse.tinybird.co");
    assert.equal(properties.TINYBIRD_DATASOURCE.default, "analytics_events");
    assert.equal(properties.TINYBIRD_DAILY_SUMMARY_READS.default, 300);
    assert.equal(properties.TINYBIRD_DAILY_STATS_READS.default, 300);
    assert.equal(properties.ANALYTICS_STATS_CACHE_MS.default, 60000);
    assert.equal(properties.ANALYTICS_STATS_RATE_LIMIT_MAX.default, 20);
  });

  test("a complete setup at 200 events a minute passes", () => {
    checkAnalyticsConfig(tinybird());
  });

  for (const name of ["TINYBIRD_APPEND_TOKEN", "TINYBIRD_READ_TOKEN"] satisfies TokenName[]) {
    test(`a missing, blank or padded ${name} stops the start`, () => {
      assertRefused(without(PASSING, name), name, /required/);
      assertRefused(tinybird({ [name]: "  " }), name, /required/);
      assertRefused(tinybird({ [name]: ` ${SECRET}` }), name, /whitespace/);
      assertRefused(tinybird({ [name]: `${SECRET}\n` }), name, /whitespace/);
    });
  }

  for (const name of ["TINYBIRD_API_URL", "TINYBIRD_SQL_URL"] as const) {
    test(`${name} must be a plain https URL`, () => {
      assertRefused(
        tinybird({ [name]: `https://user:${SECRET}@example.com` }),
        name,
        /credentials/,
      );
      assertRefused(tinybird({ [name]: `https://${SECRET}@example.com` }), name, /credentials/);
      assertRefused(tinybird({ [name]: `https://:${SECRET}@example.com` }), name, /credentials/);
      assertRefused(tinybird({ [name]: `https://example.com/?token=${SECRET}` }), name, /query/);
      assertRefused(tinybird({ [name]: `https://example.com/#${SECRET}` }), name, /fragment/);
      assertRefused(tinybird({ [name]: "http://example.com" }), name, /https/);
      // Passes the schema's `uri` format, but URL rejects it with the input in the error
      assertRefused(
        tinybird({ [name]: `https://user:${SECRET}@example.com:99999` }),
        name,
        /valid/,
      );
      checkAnalyticsConfig(tinybird({ [name]: "HTTPS://example.com" }));
    });
  }

  test("read shares over 700 a day stop the start; exactly 700 passes", () => {
    checkAnalyticsConfig(tinybird({ TINYBIRD_DAILY_SUMMARY_READS: 400 }));
    assertRefused(
      tinybird({ TINYBIRD_DAILY_SUMMARY_READS: 401 }),
      "TINYBIRD_DAILY_SUMMARY_READS \\+ TINYBIRD_DAILY_STATS_READS",
    );
  });

  test("an ingest rate that could fill the storage stops the start (600 a minute ≈ 16 GB)", () => {
    assertRefused(
      tinybird({ ANALYTICS_GLOBAL_EVENTS_PER_MINUTE: 600 }),
      "ANALYTICS_GLOBAL_EVENTS_PER_MINUTE",
    );
    const highest = Math.floor(TINYBIRD_STORAGE_LIMIT_BYTES / worstCaseStoredBytes(1));
    checkAnalyticsConfig(tinybird({ ANALYTICS_GLOBAL_EVENTS_PER_MINUTE: highest }));
    assertRefused(
      tinybird({ ANALYTICS_GLOBAL_EVENTS_PER_MINUTE: highest + 1 }),
      "ANALYTICS_GLOBAL_EVENTS_PER_MINUTE",
    );
  });

  for (const store of ["mongo", "clickhouse"] as const) {
    test(`${store} ignores the Tinybird settings`, () => {
      checkAnalyticsConfig(
        without(
          tinybird({
            ANALYTICS_STORE: store,
            ANALYTICS_GLOBAL_EVENTS_PER_MINUTE: 100000,
            TINYBIRD_SQL_URL: "http://user:pass@example.com",
            TINYBIRD_DAILY_SUMMARY_READS: 1000,
          }),
          "TINYBIRD_APPEND_TOKEN",
          "TINYBIRD_READ_TOKEN",
        ),
      );
    });
  }

  // `event` is not cut by toRow: the ingest route keeps only names from ANALYTICS_EVENTS
  for (const char of ["é", "€", "😀"]) {
    test(`MAX_ROW_BYTES bounds the largest row toRow can make (${char})`, () => {
      const longest = (n: number) => char.repeat(n);
      const row = toRow({
        event: ANALYTICS_EVENTS.reduce((a, b) => (b.length > a.length ? b : a)),
        adapter: longest(100),
        adUnitCode: longest(500),
        bidder: longest(100),
        creativeId: longest(128),
        cpm: 1,
        cur: "USD",
        uid: longest(100),
        sid: longest(100),
        page: longest(2000),
        ref: longest(2000),
        adomain: Array.from({ length: 10 }, () => longest(253)),
      });
      const strings = Object.values(row).flatMap((value): string[] => {
        if (typeof value === "string") return [value];
        if (Array.isArray(value)) return value;
        return [];
      });
      const bytes = strings.reduce((sum, s) => sum + Buffer.byteLength(s, "utf8"), 0);
      assert.ok(bytes > 1500, `expected a near-maximum row, got ${bytes} bytes`);
      assert.ok(bytes + FIXED_COLUMN_BYTES <= MAX_ROW_BYTES, `${bytes} bytes`);
    });
  }

  test("the server refuses to start on tinybird without tokens", async () => {
    await assert.rejects(
      createTestAppWithEnv({
        ANALYTICS_STORE: "tinybird",
        ANALYTICS_GLOBAL_EVENTS_PER_MINUTE: "200",
        // Blank like unset, so a token in a developer's .env does not change the outcome
        TINYBIRD_APPEND_TOKEN: "",
        TINYBIRD_READ_TOKEN: "",
      }),
      /TINYBIRD_APPEND_TOKEN/,
    );
  });

  test("a datasource name that is not an identifier stops the start", async () => {
    await assert.rejects(
      createTestAppWithEnv({ TINYBIRD_DATASOURCE: "events; DROP TABLE x" }),
      /TINYBIRD_DATASOURCE/,
    );
    const app = await createTestAppWithEnv({ TINYBIRD_DATASOURCE: "analytics_events_v2" });
    await closeTestApp(app);
  });
});
