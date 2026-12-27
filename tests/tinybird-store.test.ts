import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { createReadBudget, ReadBudgetExceededError } from "../src/modules/analytics/read-budget.js";
import { toRow } from "../src/modules/analytics/service.js";
import { clickhouseStatsQuery, formatQueryParam } from "../src/modules/analytics/stats-sql.js";
import {
  type AnalyticsRow,
  type StatsRequest,
  tinybirdStore,
} from "../src/modules/analytics/store.js";

const APPEND = "p.append-secret";
const READ = "p.read-secret";
const OPTIONS = {
  apiUrl: "https://api.tinybird.co",
  sqlUrl: "https://clickhouse.tinybird.co",
  datasource: "analytics_events",
  appendToken: APPEND,
  readToken: READ,
};
const NOW = new Date("2026-12-14T10:20:30.456Z");
/** The Events API's answer when every one of `SAMPLES` is stored. */
const ACCEPTED = () => json({ successful_rows: SAMPLES.length, quarantined_rows: 0 }, 202);
/**
 * An answer that comes only after 1 s. A real timer keeps the event loop alive: the store's
 * `AbortSignal.timeout` timer does not, and node:test would end the file before it fires.
 */
const hung = () =>
  new Promise<Response>((resolve) => setTimeout(() => resolve(new Response("")), 1_000));
const EVENTS_API_MAX_BYTES = 10_000_000;
const BATCH_SIZE = 100;

type Call = { url: URL; init: RequestInit };

/** A fetch that records each call and answers with `answer` (or throws it). */
function stubFetch(answer: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchFn: typeof fetch = async (input, init = {}) => {
    calls.push({ url: new URL(String(input)), init });
    init.signal?.throwIfAborted();
    // Like real fetch: an abort (the timeout) rejects the pending request with the signal's reason
    return await new Promise<Response>((resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      Promise.resolve(answer()).then(resolve, reject);
    });
  };
  return { calls, fetchFn };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function store(
  answer: () => Response | Promise<Response>,
  limits = { summary: 5, stats: 5 },
  timeoutMs?: number,
) {
  const stub = stubFetch(answer);
  const budget = createReadBudget(limits);
  const options = timeoutMs === undefined ? OPTIONS : { ...OPTIONS, timeoutMs };
  return { ...stub, budget, store: tinybirdStore(options, budget, stub.fetchFn) };
}

/** Asserts `promise` rejects with a message holding no token, URL or body text. */
async function assertCleanRejection(promise: Promise<unknown>, expected: RegExp) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, expected);
    for (const secret of [APPEND, READ, "tinybird.co", "secret body"]) {
      assert.ok(!error.message.includes(secret), `message shows ${secret}`);
    }
    assert.equal(error.cause, undefined, "the original error is attached");
    return true;
  });
}

const atLimit = (bytes: number, char: string) => char.repeat(Math.ceil(bytes / 2));

/** Plan §3 sample rows 1–6. */
const SAMPLES: AnalyticsRow[] = [
  toRow({ event: "pageLoad", page: "https://site/" }, NOW),
  toRow(
    {
      event: "bidResponse",
      adapter: "appnexus",
      bidder: "appnexus",
      cpm: 1.25,
      page: "/news",
      adomain: ["a.com"],
    },
    NOW,
  ),
  toRow(
    {
      event: "bidWon",
      adapter: "rubicon",
      bidder: "rubicon",
      cpm: 2.5,
      page: "/статті/новини",
      adomain: ["b.com", "c.com", "d.com", "e.com"],
    },
    NOW,
  ),
  toRow(
    {
      event: "bidWon",
      adapter: atLimit(64, "é"),
      adUnitCode: atLimit(128, "é"),
      bidder: atLimit(64, "é"),
      creativeId: atLimit(128, "é"),
      uid: atLimit(64, "é"),
      sid: atLimit(64, "é"),
      page: atLimit(512, "é"),
      ref: atLimit(512, "é"),
      adomain: [atLimit(100, "é"), atLimit(100, "é"), atLimit(100, "é")],
    },
    NOW,
  ),
  toRow({ event: "auctionEnd", page: "/😀" }, NOW),
  toRow({ event: "bidTimeout", adapter: "ix", page: '/a"b\\c' }, NOW),
];

const STATS: StatsRequest = {
  from: new Date("2026-12-07T00:00:00Z"),
  toExclusive: new Date("2026-12-15T00:00:00Z"),
  groupBy: ["day", "event"],
  metrics: ["count", "wins", "cpmAvg"],
  limit: 50,
};

describe("tinybirdStore insert", () => {
  test("one POST to the Events API with the append token and one NDJSON line per row", async () => {
    const s = store(() => json({ successful_rows: SAMPLES.length, quarantined_rows: 0 }, 202));
    await s.store.insert(SAMPLES);

    assert.equal(s.calls.length, 1);
    const [call] = s.calls;
    assert.ok(call);
    assert.equal(call.url.origin + call.url.pathname, "https://api.tinybird.co/v0/events");
    assert.deepEqual([...call.url.searchParams], [["name", "analytics_events"]]);
    assert.equal(call.init.method, "POST");
    const headers = new Headers(call.init.headers);
    assert.equal(headers.get("authorization"), `Bearer ${APPEND}`);
    assert.equal(headers.get("content-type"), "application/x-ndjson");
    assert.ok(call.init.signal instanceof AbortSignal, "no timeout signal");
    assert.equal(call.init.redirect, "error");

    assert.equal(typeof call.init.body, "string");
    const lines = String(call.init.body).split("\n");
    assert.equal(lines.length, SAMPLES.length);
    lines.forEach((line, i) => {
      const sent: unknown = JSON.parse(line);
      const row = SAMPLES[i];
      assert.ok(row);
      // Same fields, only ts as ClickHouse DateTime text (UTC, seconds)
      assert.deepEqual(sent, { ...row, ts: "2026-12-14 10:20:30" });
    });
  });

  test("the samples keep their edge shapes through toRow and NDJSON", async () => {
    const s = store(ACCEPTED);
    await s.store.insert(SAMPLES);
    const lines = String(s.calls[0]?.init.body).split("\n");
    const sent = lines.map((line): unknown => JSON.parse(line));
    assert.deepEqual(sent[0], { ...SAMPLES[0], ts: "2026-12-14 10:20:30" });
    assert.deepEqual(SAMPLES[0]?.adomain, []);
    assert.deepEqual(SAMPLES[2]?.adomain, ["b.com", "c.com", "d.com"]);
    assert.equal(SAMPLES[2]?.page, "/статті/новини");
    assert.equal(SAMPLES[4]?.page, "/😀");
    assert.equal(SAMPLES[5]?.page, '/a"b\\c');
    assert.equal(Buffer.byteLength(SAMPLES[3]?.page ?? ""), 512);
    // The max row is one line, and a batch of 100 is far under the Events API's 10 MB
    assert.ok(Buffer.byteLength(lines[3] ?? "") * BATCH_SIZE < EVENTS_API_MAX_BYTES);
  });

  test("quarantined rows fail the write even on a 2xx answer", async () => {
    for (const status of [200, 202]) {
      const s = store(() => json({ successful_rows: 5, quarantined_rows: 1 }, status));
      await assertCleanRejection(s.store.insert(SAMPLES), /1 of 6 rows quarantined/);
    }
  });

  test("a non-2xx answer fails with the status only", async () => {
    for (const status of [400, 401, 403, 429, 500, 503]) {
      const s = store(() => new Response(`secret body ${APPEND}`, { status }));
      await assertCleanRejection(s.store.insert(SAMPLES), new RegExp(`HTTP ${status}`));
    }
  });

  test("an answer without a quarantine count fails", async () => {
    for (const body of ["not json", "{}", '{"quarantined_rows":"0"}']) {
      const s = store(() => new Response(body, { status: 202 }));
      await assertCleanRejection(s.store.insert(SAMPLES), /unexpected answer/);
    }
  });

  test("a network error or timeout fails without the original error", async () => {
    const network = store(() => {
      throw new TypeError("fetch failed", { cause: new Error(`connect to ${READ}`) });
    });
    await assertCleanRejection(network.store.insert(SAMPLES), /request failed/);

    const slow = store(() => {
      throw new DOMException(`timed out ${APPEND}`, "TimeoutError");
    });
    await assertCleanRejection(slow.store.insert(SAMPLES), /timed out/);
  });

  test("an empty batch sends nothing", async () => {
    const s = store(ACCEPTED);
    await s.store.insert([]);
    assert.equal(s.calls.length, 0);
  });

  test("row counts that do not add up to the batch fail the write", async () => {
    for (const body of [
      { successful_rows: 0, quarantined_rows: 0 },
      { successful_rows: 6, quarantined_rows: -1 },
      { successful_rows: 5.5, quarantined_rows: 0.5 },
      { quarantined_rows: 0 },
    ]) {
      const s = store(() => json(body, 202));
      await assertCleanRejection(s.store.insert(SAMPLES), /unexpected answer/);
    }
  });

  test("a hung request is aborted by the timeout", async () => {
    const s = store(hung, undefined, 20);
    await assertCleanRejection(s.store.insert(SAMPLES), /timed out/);
  });

  test("a failed cancel of the error body still reports the status", async () => {
    const body = new ReadableStream({
      cancel() {
        throw new Error(`cancel failed ${APPEND}`);
      },
    });
    const s = store(() => new Response(body, { status: 503 }));
    await assertCleanRejection(s.store.insert(SAMPLES), /HTTP 503/);
  });

  test("reads are not spent by writes", async () => {
    const s = store(ACCEPTED, { summary: 0, stats: 0 });
    await s.store.insert(SAMPLES);
    assert.equal(s.budget.used("summary") + s.budget.used("stats"), 0);
  });
});

describe("tinybirdStore stats", () => {
  test("sends the ClickHouse stats SQL to the SQL interface with the read token", async () => {
    const s = store(() => new Response('{"day":"2026-12-14","event":"bidWon","count":3}\n'));
    const rows = await s.store.stats(STATS, "stats");

    assert.deepEqual(rows, [{ day: "2026-12-14", event: "bidWon", count: 3 }]);
    const [call] = s.calls;
    assert.ok(call);
    assert.equal(call.url.origin, "https://clickhouse.tinybird.co");
    const expected = clickhouseStatsQuery(STATS, "`analytics_events`");
    assert.equal(call.init.body, `${expected.sql} FORMAT JSONEachRow`);
    assert.equal(call.url.searchParams.get("param_from"), "2026-12-07 00:00:00");
    assert.equal(call.url.searchParams.get("param_to"), "2026-12-15 00:00:00");
    assert.equal(call.url.searchParams.get("param_limit"), "50");
    assert.equal(call.url.searchParams.get("output_format_json_quote_64bit_integers"), "0");
    // The token is in the header only, never in the URL
    assert.ok(!call.url.href.includes(READ));
    const auth = new Headers(call.init.headers).get("authorization") ?? "";
    assert.equal(Buffer.from(auth.replace(/^Basic /, ""), "base64").toString(), `:${READ}`);
  });

  test("an event filter is sent as a ClickHouse array parameter", async () => {
    const s = store(() => new Response(""));
    await s.store.stats({ ...STATS, events: ["bidWon", "win"] }, "summary");
    assert.equal(s.calls[0]?.url.searchParams.get("param_events"), "['bidWon','win']");
    assert.equal(formatQueryParam(["a'b", "c\\d"]), "['a\\'b','c\\\\d']");
    assert.equal(formatQueryParam(["a\nb\tc\rd\0e"]), "['a\\nb\\tc\\rd\\0e']");
    assert.equal(formatQueryParam(50), "50");
  });

  // Tinybird reads a `param_*` String in the escaped text format: a bare backslash or tab would
  // change the value (or fail the read) before it reaches the SQL
  test("a scalar string parameter is escaped like an array item, without quotes", () => {
    assert.equal(formatQueryParam("a\\b"), "a\\\\b");
    assert.equal(formatQueryParam("a'b"), "a\\'b");
    assert.equal(formatQueryParam("a\nb\tc\rd\0e"), "a\\nb\\tc\\rd\\0e");
    assert.equal(formatQueryParam("2026-12-27 00:00:00"), "2026-12-27 00:00:00");
    assert.equal(formatQueryParam("банер"), "банер");
  });

  test("a paged read with filters sends the offset and every filter as parameters", async () => {
    const line =
      '{"day":"2026-12-14","count":2,"total_rows":7,"total_count":9,"total_wins":4,' +
      '"total_bids":5,"total_cpm_sum":6.5}\n';
    const s = store(() => new Response(line));
    const paged: StatsRequest = {
      ...STATS,
      groupBy: ["day"],
      metrics: ["count"],
      limit: 20,
      page: 3,
      events: ["bidWon"],
      adapter: "ix",
      creativeId: "a\\b'c",
      cpmMin: 0.35,
      cpmMax: 1.15,
    };
    const rows = await s.store.stats(paged, "stats");

    assert.deepEqual(rows, [
      {
        day: "2026-12-14",
        count: 2,
        total_rows: 7,
        total_count: 9,
        total_wins: 4,
        total_bids: 5,
        total_cpm_sum: 6.5,
      },
    ]);
    const params = s.calls[0]?.url.searchParams;
    assert.equal(params?.get("param_limit"), "20");
    assert.equal(params?.get("param_offset"), "40");
    assert.equal(params?.get("param_events"), "['bidWon']");
    assert.equal(params?.get("param_adapter"), "ix");
    assert.equal(params?.get("param_creativeId"), "a\\\\b\\'c");
    assert.equal(params?.get("param_cpmMin"), "0.35");
    assert.equal(params?.get("param_cpmMax"), "1.15");
    assert.equal(
      s.calls[0]?.init.body,
      `${clickhouseStatsQuery(paged, "`analytics_events`").sql} FORMAT JSONEachRow`,
    );
  });

  test("no matching rows → empty list (sample row 7)", async () => {
    const s = store(() => new Response(""));
    assert.deepEqual(await s.store.stats(STATS, "stats"), []);
  });

  test("each read takes one from its own share, and a spent share sends nothing", async () => {
    const s = store(() => new Response(""), { summary: 1, stats: 2 });
    await s.store.stats(STATS, "stats");
    await s.store.stats(STATS, "stats");
    await assert.rejects(s.store.stats(STATS, "stats"), ReadBudgetExceededError);
    assert.equal(s.calls.length, 2);
    await s.store.stats(STATS, "summary");
    assert.equal(s.calls.length, 3);
  });

  test("a failed or refused read still spends its share: Tinybird counts attempts", async () => {
    const s = store(() => new Response("", { status: 500 }), { summary: 1, stats: 1 });
    await assert.rejects(s.store.stats(STATS, "stats"));
    assert.equal(s.budget.used("stats"), 1);
    const limited = store(() => new Response("", { status: 429 }), { summary: 1, stats: 1 });
    await assert.rejects(limited.store.stats(STATS, "stats"), ReadBudgetExceededError);
    assert.equal(limited.budget.used("stats"), 1);
  });

  test("a hung read is aborted by the timeout and carries the signal", async () => {
    const s = store(hung, undefined, 20);
    await assertCleanRejection(s.store.stats(STATS, "stats"), /timed out/);
    assert.ok(s.calls[0]?.init.signal instanceof AbortSignal);
    assert.equal(s.calls[0]?.init.redirect, "error");
  });

  test("a 429 whose body cannot be cancelled is still a spent budget", async () => {
    const body = new ReadableStream({
      cancel() {
        throw new Error("cancel failed");
      },
    });
    const s = store(() => new Response(body, { status: 429 }));
    await assert.rejects(s.store.stats(STATS, "stats"), ReadBudgetExceededError);
  });

  test("Tinybird's 429 is a spent budget; other failures are plain errors", async () => {
    const limited = store(() => new Response("secret body", { status: 429 }));
    await assert.rejects(limited.store.stats(STATS, "stats"), ReadBudgetExceededError);

    const failed = store(() => new Response(`secret body ${READ}`, { status: 500 }));
    await assertCleanRejection(failed.store.stats(STATS, "stats"), /HTTP 500/);

    const garbled = store(() => new Response("{not json"));
    await assertCleanRejection(garbled.store.stats(STATS, "stats"), /unexpected answer/);
  });
});
