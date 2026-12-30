import { strict as assert } from "node:assert";
import { after, afterEach, before, beforeEach, describe, mock, test } from "node:test";
import type { FastifyInstance } from "fastify";
import {
  ANALYTICS_EVENTS,
  EVENTS_BODY_LIMIT_BYTES,
  STORED_ADOMAINS,
  STORED_BYTES,
} from "../src/modules/analytics/schemas.js";
import {
  createDropLog,
  cutUtf8,
  isAnalyticsEvent,
  toRow,
} from "../src/modules/analytics/service.js";
import { parseCountResult } from "../src/utils/mongo-count.js";
import { ensureTtlIndex, type RawCommandClient } from "../src/utils/mongo-ttl.js";
import {
  createWriteBudget,
  STORED_COUNT_REFRESH_MS,
  STORED_COUNT_TIMEOUT_MS,
} from "../src/utils/write-budget.js";
import { closeTestApp, createTestAppWithEnv, MINUTE_MS, throughRender } from "./setup.js";

/**
 * ABE-R33: the public ingest must not be able to fill the free database quota. Bounds: an event
 * name allowlist, byte budgets on stored fields, a 64 KB body, a global per-minute budget and a
 * cap on stored rows (read from the database, so it survives restarts).
 */

/**
 * The bounds as numbers, not read back from the code: a test that imports the constant would
 * follow any change to it. Together they size the worst stored row (≈ 2.3 KB).
 */
const BODY_LIMIT_BYTES = 64 * 1024;
const EXPECTED_STORED_BYTES = { url: 512, adUnitCode: 128, creativeId: 128, id: 64, domain: 100 };
const EXPECTED_STORED_ADOMAINS = 3;

const bytes = (value: string) => Buffer.byteLength(value);

describe("stored bounds", () => {
  test("the byte budgets and the body limit are the ones the storage estimate is based on", () => {
    assert.deepEqual({ ...STORED_BYTES }, EXPECTED_STORED_BYTES);
    assert.equal(STORED_ADOMAINS, EXPECTED_STORED_ADOMAINS);
    assert.equal(EVENTS_BODY_LIMIT_BYTES, BODY_LIMIT_BYTES);
  });
});
/** A 4-byte character (one emoji, two UTF-16 units). */
const EMOJI = "😀";
const LONE_SURROGATE = "\uD800";

/** A clock the test moves by hand. */
function fakeClock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

/** A count the test resolves by hand, to keep it in flight. */
function deferredCount() {
  let resolve: (n: number) => void = () => {};
  let reject: (err: unknown) => void = () => {};
  const promise = new Promise<number>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("cutUtf8", () => {
  test("keeps a value within the budget as it is", () => {
    const value = "a".repeat(512);
    assert.equal(cutUtf8(value, 512), value);
    assert.equal(cutUtf8("", 512), "");
  });

  for (const [length, expected] of [
    [511, 511],
    [512, 512],
    [513, 512],
  ] as const) {
    test(`ASCII of ${length} bytes keeps ${expected}`, () => {
      assert.equal(cutUtf8("a".repeat(length), 512).length, expected);
    });
  }

  test("never cuts inside a character: an emoji across the limit is left out whole", () => {
    // 510 bytes + a 4-byte emoji = 514: the emoji does not fit
    const cut = cutUtf8(`${"a".repeat(510)}${EMOJI}b`, 512);
    assert.equal(cut, "a".repeat(510));
    // 508 + 4 = 512: it fits exactly
    assert.equal(cutUtf8(`${"a".repeat(508)}${EMOJI}b`, 512), `${"a".repeat(508)}${EMOJI}`);
  });

  test("a value of only 4-byte characters stays within the budget", () => {
    const cut = cutUtf8(EMOJI.repeat(2048), 512);
    assert.equal(bytes(cut), 512);
    assert.equal([...cut].length, 128);
  });

  test("a lone surrogate becomes U+FFFD (3 bytes): stored text is always valid UTF-8", () => {
    const cut = cutUtf8(`${"a".repeat(510)}${LONE_SURROGATE}`, 512);
    assert.equal(cut, "a".repeat(510));
    assert.equal(cutUtf8(`${"a".repeat(509)}${LONE_SURROGATE}`, 512), `${"a".repeat(509)}\uFFFD`);
    assert.equal(cutUtf8(`x${LONE_SURROGATE}y\uDC00`, 512), "x\uFFFDy\uFFFD");
    assert.equal(cutUtf8(EMOJI, 512), EMOJI);
    // Only the surrogate without a partner is replaced, next to a valid pair on either side
    assert.equal(cutUtf8(`\uD800${EMOJI}`, 512), `\uFFFD${EMOJI}`);
    assert.equal(cutUtf8(`${EMOJI}\uDC00`, 512), `${EMOJI}\uFFFD`);
    assert.equal(cutUtf8(`a\uD800`, 512), "a\uFFFD");
  });
});

describe("toRow: stored byte budgets", () => {
  test("every string is cut to its budget, adomain to the first entries", () => {
    const long = EMOJI.repeat(2048);
    const row = toRow({
      event: "bidWon",
      adapter: long,
      adUnitCode: long,
      bidder: long,
      creativeId: long,
      uid: long,
      sid: long,
      page: long,
      ref: long,
      adomain: Array.from({ length: 10 }, (_, i) => `${i}${"d".repeat(252)}`),
    });
    assert.equal(bytes(row.page), STORED_BYTES.url);
    assert.equal(bytes(row.ref), STORED_BYTES.url);
    assert.equal(bytes(row.adUnitCode), STORED_BYTES.adUnitCode);
    assert.equal(bytes(row.creativeId), STORED_BYTES.creativeId);
    for (const field of [row.adapter, row.bidder, row.uid, row.sid]) {
      assert.equal(bytes(field), STORED_BYTES.id);
    }
    assert.equal(row.adomain.length, STORED_ADOMAINS);
    assert.deepEqual(
      row.adomain.map((d) => [d[0], bytes(d)]),
      [
        ["0", STORED_BYTES.domain],
        ["1", STORED_BYTES.domain],
        ["2", STORED_BYTES.domain],
      ],
    );
  });

  for (const [address, stored] of [
    ["https://x.test/a?email=me@x.test#top", "https://x.test/a"],
    ["https://x.test/a?q=1", "https://x.test/a"],
    ["https://x.test/a#token=1?b", "https://x.test/a"],
    ["https://x.test/a/", "https://x.test/a/"],
  ] as const) {
    test(`page and referrer ${address} are stored as ${stored}`, () => {
      const row = toRow({ event: "pageLoad", page: address, ref: address });
      assert.deepEqual([row.page, row.ref], [stored, stored]);
    });
  }

  test("a numeric creative id is stored as text; nulls become empty values", () => {
    const row = toRow({ event: "pageLoad", creativeId: 42, page: null, ref: null });
    assert.equal(row.creativeId, "42");
    assert.equal(row.page, "");
    assert.equal(row.ref, "");
    assert.deepEqual(row.adomain, []);
  });
});

describe("isAnalyticsEvent", () => {
  test("accepts exactly the 14 stored names", () => {
    assert.equal(ANALYTICS_EVENTS.length, 14);
    for (const name of ANALYTICS_EVENTS) assert.ok(isAnalyticsEvent(name), name);
  });

  for (const name of ["custom", "pageload", "PageLoad", "win", "bidWon ", ""]) {
    test(`rejects ${JSON.stringify(name)}`, () => {
      assert.equal(isAnalyticsEvent(name), false);
    });
  }
});

describe("parseCountResult", () => {
  const good: Array<[unknown, number]> = [
    [{ n: 0, ok: 1 }, 0],
    [{ n: 12, ok: 1 }, 12],
    [{ n: { $numberLong: "100000" } }, 100_000],
    [{ n: { $numberInt: "7" } }, 7],
  ];
  for (const [res, n] of good) {
    test(`reads ${JSON.stringify(res)} as ${n}`, () => {
      assert.equal(parseCountResult(res), n);
    });
  }

  const bad: unknown[] = [
    null,
    {},
    { n: -1 },
    { n: 1.5 },
    { n: "5" },
    { n: Number.NaN },
    { n: { $numberLong: "" } },
    { n: { $numberLong: "1e3" } },
    { n: { $numberLong: "-5" } },
    { n: {} },
  ];
  for (const res of bad) {
    test(`rejects ${JSON.stringify(res)}`, () => {
      assert.throws(() => parseCountResult(res));
    });
  }
});

describe("createWriteBudget: per-minute window", () => {
  test("takes what fits, drops the rest, and opens again in the next minute", async () => {
    const clock = fakeClock();
    const budget = createWriteBudget({ perMinute: 5, maxStored: 1000, now: clock.now });
    assert.deepEqual(await budget.take(3), { accepted: 3, dropped: 0 });
    assert.deepEqual(await budget.take(3), { accepted: 2, dropped: 1, reason: "rate" });
    assert.deepEqual(await budget.take(1), { accepted: 0, dropped: 1, reason: "rate" });

    clock.advance(MINUTE_MS - 1);
    assert.deepEqual(await budget.take(1), { accepted: 0, dropped: 1, reason: "rate" });
    clock.advance(1);
    assert.deepEqual(await budget.take(5), { accepted: 5, dropped: 0 });
  });

  test("one client gets at most half of the minute, another its own half", async () => {
    const clock = fakeClock();
    const budget = createWriteBudget({
      perMinute: 11,
      maxStored: 1000,
      clientsPerMinute: 2,
      now: clock.now,
    });
    assert.deepEqual(await budget.take(4, "a"), { accepted: 4, dropped: 0 });
    assert.deepEqual(await budget.take(4, "a"), {
      accepted: 1,
      dropped: 3,
      reason: "client_share",
    });
    assert.deepEqual(await budget.take(5, "b"), { accepted: 5, dropped: 0 });
    assert.deepEqual(await budget.take(5, "c"), { accepted: 1, dropped: 4, reason: "rate" });

    clock.advance(MINUTE_MS);
    assert.deepEqual(await budget.take(5, "a"), { accepted: 5, dropped: 0 }, "a new minute");
  });

  test("a budget of 1 still lets one client write", async () => {
    const budget = createWriteBudget({ perMinute: 1, maxStored: 1000, clientsPerMinute: 2 });
    assert.deepEqual(await budget.take(1, "a"), { accepted: 1, dropped: 0 });
  });

  test("a store without a count has no stored cap", async () => {
    const budget = createWriteBudget({ perMinute: 100, maxStored: 1 });
    assert.deepEqual(await budget.take(50), { accepted: 50, dropped: 0 });
  });
});

describe("createWriteBudget: stored cap", () => {
  test("drops everything at the cap, and accepts again once a later count is lower", async () => {
    const clock = fakeClock();
    let stored = 10;
    const budget = createWriteBudget({
      perMinute: 1000,
      maxStored: 10,
      countStored: async () => stored,
      now: clock.now,
    });
    assert.deepEqual(await budget.take(4), { accepted: 0, dropped: 4, reason: "stored_cap" });

    stored = 7; // the TTL removed rows
    clock.advance(STORED_COUNT_REFRESH_MS);
    // This call starts the refresh in the background and still uses the old number
    assert.equal((await budget.take(1)).accepted, 0);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(await budget.take(5), { accepted: 3, dropped: 2, reason: "stored_cap" });
  });

  test("rows accepted since the last count are added to it", async () => {
    const budget = createWriteBudget({
      perMinute: 1000,
      maxStored: 10,
      countStored: async () => 0,
    });
    assert.equal((await budget.take(6)).accepted, 6);
    assert.deepEqual(await budget.take(6), { accepted: 4, dropped: 2, reason: "stored_cap" });
  });

  test("the first call waits for the first count; parallel calls share one count", async () => {
    const pending = deferredCount();
    let calls = 0;
    const budget = createWriteBudget({
      perMinute: 1000,
      maxStored: 1000,
      countStored: () => {
        calls += 1;
        return pending.promise;
      },
    });
    const takes = Array.from({ length: 100 }, () => budget.take(1));
    let settled = false;
    void Promise.all(takes).then(() => {
      settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false, "nothing is accepted before the first count");

    pending.resolve(0);
    const results = await Promise.all(takes);
    assert.equal(calls, 1);
    assert.equal(
      results.reduce((sum, r) => sum + r.accepted, 0),
      100,
    );
  });

  test("a failed count closes the cap, is logged once, and is cached until the next refresh", async () => {
    const clock = fakeClock();
    let calls = 0;
    let fail = true;
    const errors: unknown[] = [];
    const budget = createWriteBudget({
      perMinute: 1000,
      maxStored: 1000,
      countStored: async () => {
        calls += 1;
        if (fail) throw new Error("db down");
        return 0;
      },
      onCountError: (err) => errors.push(err),
      now: clock.now,
    });
    for (let i = 0; i < 20; i++) {
      assert.deepEqual(await budget.take(1), { accepted: 0, dropped: 1, reason: "stored_cap" });
    }
    assert.equal(calls, 1);
    assert.equal(errors.length, 1);

    fail = false;
    clock.advance(STORED_COUNT_REFRESH_MS);
    await budget.take(1); // starts the refresh
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 2);
    assert.deepEqual(await budget.take(1), { accepted: 1, dropped: 0 });
  });

  test("a count that never answers times out, closes the cap, and does not block refreshes", async () => {
    assert.equal(STORED_COUNT_TIMEOUT_MS, 5_000);
    const clock = fakeClock();
    let calls = 0;
    let hang = true;
    const errors: unknown[] = [];
    const budget = createWriteBudget({
      perMinute: 1000,
      maxStored: 1000,
      countStored: () => {
        calls += 1;
        return hang ? new Promise<number>(() => {}) : Promise.resolve(0);
      },
      onCountError: (err) => errors.push(err),
      countTimeoutMs: 20,
      now: clock.now,
    });
    assert.deepEqual(await budget.take(1), { accepted: 0, dropped: 1, reason: "stored_cap" });
    assert.match(String(errors[0]), /timed out/);

    hang = false;
    clock.advance(STORED_COUNT_REFRESH_MS);
    await budget.take(1); // starts the refresh: the hung count is no longer in flight
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 2);
    assert.deepEqual(await budget.take(1), { accepted: 1, dropped: 0 });
  });

  test("a count that answers after its timeout is ignored: the cap stays closed", async () => {
    const late = deferredCount();
    const budget = createWriteBudget({
      perMinute: 1000,
      maxStored: 1000,
      countStored: () => late.promise,
      countTimeoutMs: 20,
    });
    assert.deepEqual(await budget.take(1), { accepted: 0, dropped: 1, reason: "stored_cap" });
    late.resolve(0);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(await budget.take(1), { accepted: 0, dropped: 1, reason: "stored_cap" });
  });

  test("a count that throws at once is a failed count, not a failed request", async () => {
    const errors: unknown[] = [];
    const budget = createWriteBudget({
      perMinute: 1000,
      maxStored: 1000,
      countStored: () => {
        throw new Error("no connection");
      },
      onCountError: (err) => errors.push(err),
    });
    assert.deepEqual(await budget.take(1), { accepted: 0, dropped: 1, reason: "stored_cap" });
    assert.equal(errors.length, 1);
  });

  test("a refresh that fails after a good count closes the cap until the next one", async () => {
    const clock = fakeClock();
    let fail = false;
    const budget = createWriteBudget({
      perMinute: 1000,
      maxStored: 1000,
      countStored: async () => {
        if (fail) throw new Error("db down");
        return 0;
      },
      now: clock.now,
    });
    assert.deepEqual(await budget.take(1), { accepted: 1, dropped: 0 });
    fail = true;
    clock.advance(STORED_COUNT_REFRESH_MS);
    await budget.take(1); // starts the refresh that fails
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(await budget.take(1), { accepted: 0, dropped: 1, reason: "stored_cap" });
  });

  test("a malformed count closes the cap like a failed one", async () => {
    const errors: unknown[] = [];
    const budget = createWriteBudget({
      perMinute: 1000,
      maxStored: 1000,
      countStored: async () => parseCountResult({ n: "lots" }),
      onCountError: (err) => errors.push(err),
    });
    assert.deepEqual(await budget.take(2), { accepted: 0, dropped: 2, reason: "stored_cap" });
    assert.equal(errors.length, 1);
  });
});

describe("ingest route: limits", () => {
  let app: FastifyInstance;
  const PER_MINUTE = 12;
  /** One address: half of the minute. */
  const PER_CLIENT = 6;
  const MAX_STORED = 20;

  const post = (payload: unknown, ip = "198.51.100.20") =>
    app.inject({
      method: "POST",
      url: "/api/analytics/events",
      payload: payload as object,
      remoteAddress: ip,
    });
  const postRaw = (body: string) =>
    app.inject({
      method: "POST",
      url: "/api/analytics/events",
      headers: { "content-type": "application/json" },
      payload: body,
      remoteAddress: "198.51.100.21",
    });
  const pageLoads = (n: number) => Array.from({ length: n }, () => ({ event: "pageLoad" }));
  const stored = async () => {
    await app.analyticsReporter.flush();
    return app.prisma.analyticsEvent.count();
  };
  const droppedMetric = async (reason: string) => {
    const metric = app.metrics?.register.getSingleMetric("analytics_events_dropped_total");
    const values = (await metric?.get())?.values ?? [];
    return values.find((v) => v.labels.reason === reason)?.value ?? 0;
  };

  beforeEach(async () => {
    app = await createTestAppWithEnv({
      ANALYTICS_GLOBAL_EVENTS_PER_MINUTE: String(PER_MINUTE),
      ANALYTICS_MAX_STORED_EVENTS: String(MAX_STORED),
    });
  });
  afterEach(async () => {
    await closeTestApp(app);
    mock.restoreAll();
  });

  test("unknown event names are dropped, known ones in the same batch are stored", async () => {
    const res = await post([{ event: "custom" }, { event: "pageLoad" }, { event: "win" }]);
    assert.equal(res.statusCode, 204);
    await app.analyticsReporter.flush();
    const rows = await app.prisma.analyticsEvent.findMany();
    assert.deepEqual(
      rows.map((r) => r.event),
      ["pageLoad"],
    );
    assert.equal(await droppedMetric("unknown_event"), 2);
  });

  test("the ad module load event is stored", async () => {
    const res = await post([{ event: "adModuleLoad", adapter: "adtell" }]);
    assert.equal(res.statusCode, 204);
    await app.analyticsReporter.flush();
    const rows = await app.prisma.analyticsEvent.findMany();
    assert.deepEqual(
      rows.map((r) => [r.event, r.adapter]),
      [["adModuleLoad", "adtell"]],
    );
  });

  test("the global per-minute budget holds across addresses, and the route still answers 204", async () => {
    for (const ip of ["198.51.100.30", "198.51.100.31", "198.51.100.32"]) {
      assert.equal((await post(pageLoads(5), ip)).statusCode, 204);
    }
    assert.equal(await stored(), PER_MINUTE);
    assert.equal(await droppedMetric("rate"), 3);
    assert.equal(await droppedMetric("client_share"), 0);
  });

  test("one address stops at its share; another visitor's event is still stored", async () => {
    for (let i = 0; i < 4; i++) {
      assert.equal((await post(pageLoads(5), "198.51.100.30")).statusCode, 204);
    }
    assert.equal((await post([{ event: "bidWon" }], "198.51.100.31")).statusCode, 204);
    assert.equal(await stored(), PER_CLIENT + 1);
    assert.equal(await app.prisma.analyticsEvent.count({ where: { event: "bidWon" } }), 1);
    assert.equal(await droppedMetric("client_share"), 20 - PER_CLIENT);
  });

  test("the share belongs to the visitor, not to the proxy every request comes from", async () => {
    const postFrom = (visitor: string) =>
      app.inject({
        method: "POST",
        url: "/api/analytics/events",
        payload: pageLoads(PER_MINUTE),
        ...throughRender(visitor),
      });
    assert.equal((await postFrom("8.8.8.8")).statusCode, 204);
    assert.equal(await stored(), PER_CLIENT);
    assert.equal((await postFrom("9.9.9.9")).statusCode, 204);
    assert.equal(await stored(), PER_CLIENT * 2);
  });

  test("at the stored cap nothing more is stored", async () => {
    await app.prisma.analyticsEvent.createMany({
      data: Array.from({ length: MAX_STORED }, () => toRow({ event: "pageLoad" })),
    });
    assert.equal((await post(pageLoads(2))).statusCode, 204);
    assert.equal(await stored(), MAX_STORED);
    assert.equal(await droppedMetric("stored_cap"), 2);
  });

  test("a stored page longer than its budget is cut in bytes", async () => {
    const page = `https://x.test/${EMOJI.repeat(500)}`;
    assert.equal((await post([{ event: "pageLoad", page }])).statusCode, 204);
    await app.analyticsReporter.flush();
    const row = await app.prisma.analyticsEvent.findFirstOrThrow();
    assert.ok(bytes(row.page) <= STORED_BYTES.url);
    assert.ok(page.startsWith(row.page));
  });

  test("the body limit is 64 KB: one byte more is a 413 and uses no budget", async () => {
    const shell = (n: number) => `[{"event":"pageLoad","page":"${"a".repeat(n)}"}]`;
    const fill = BODY_LIMIT_BYTES - shell(0).length;
    const atLimit = shell(fill);
    assert.equal(atLimit.length, BODY_LIMIT_BYTES);
    // Exactly at the limit the body is read; this one is then refused by the schema (page)
    assert.equal((await postRaw(atLimit)).statusCode, 400);
    assert.equal((await postRaw(shell(fill + 1))).statusCode, 413);
    // The address of the two refused bodies still has its whole share
    const whole = JSON.stringify(pageLoads(PER_CLIENT));
    assert.equal((await postRaw(whole)).statusCode, 204);
    assert.equal(await stored(), PER_CLIENT);
  });

  test("a lone surrogate in a field is stored as U+FFFD, and the batch with it is stored", async () => {
    const res = await post([
      {
        event: "bidWon",
        page: `https://x.test/${LONE_SURROGATE}`,
        adUnitCode: `slot${LONE_SURROGATE}`,
        adomain: [`d${LONE_SURROGATE}.test`],
      },
      { event: "pageLoad", page: "https://x.test/ok" },
    ]);
    assert.equal(res.statusCode, 204);
    await app.analyticsReporter.flush();
    const rows = await app.prisma.analyticsEvent.findMany({ orderBy: { event: "asc" } });
    assert.deepEqual(
      rows.map((r) => [r.page, r.adUnitCode, r.adomain]),
      [
        ["https://x.test/\uFFFD", "slot\uFFFD", ["d\uFFFD.test"]],
        ["https://x.test/ok", "", []],
      ],
    );
  });

  /** A timer the test fires by hand. */
  const manualSchedule = () => {
    const timers: Array<{ fn: () => void; ms: number }> = [];
    return { timers, schedule: (fn: () => void, ms: number) => void timers.push({ fn, ms }) };
  };

  test("dropped events are logged at most once a minute", async () => {
    const warn = mock.method(app.log, "warn");
    const clock = fakeClock();
    const { timers, schedule } = manualSchedule();
    const record = createDropLog(app, clock.now, schedule);
    record("rate", 3);
    record("rate", 4);
    record("stored_cap", 1);
    assert.equal(warn.mock.callCount(), 1);
    assert.equal(timers.length, 1);
    clock.advance(MINUTE_MS);
    record("rate", 1);
    assert.equal(warn.mock.callCount(), 2);
    assert.deepEqual(warn.mock.calls[1]?.arguments[0], { dropped: { rate: 5, stored_cap: 1 } });
    timers[0]?.fn(); // nothing left: the timer adds no line
    assert.equal(warn.mock.callCount(), 2);
  });

  test("drops held back are logged when the minute ends, also if no more drops come", async () => {
    const warn = mock.method(app.log, "warn");
    const clock = fakeClock();
    const { timers, schedule } = manualSchedule();
    const record = createDropLog(app, clock.now, schedule);
    record("rate", 1);
    clock.advance(10_000);
    record("stored_cap", 2);
    record("stored_cap", 3);
    assert.deepEqual(
      timers.map((t) => t.ms),
      [MINUTE_MS - 10_000],
    );
    clock.advance(MINUTE_MS - 10_000);
    timers[0]?.fn();
    assert.equal(warn.mock.callCount(), 2);
    assert.deepEqual(warn.mock.calls[1]?.arguments[0], { dropped: { stored_cap: 5 } });
  });

  test("a timer that fires late never logs twice within a minute, nor loses drops", async () => {
    const warn = mock.method(app.log, "warn");
    const clock = fakeClock();
    const { timers, schedule } = manualSchedule();
    const record = createDropLog(app, clock.now, schedule);
    record("rate", 1); // logged at 0
    clock.advance(10_000);
    record("rate", 2); // held, timer for 60 s
    clock.advance(51_000);
    record("rate", 3); // 61 s: logged now with 2 + 3, before the late timer
    clock.advance(1_000);
    record("rate", 4); // 62 s: held
    timers.shift()?.fn(); // the first timer, late: one second after the last line
    assert.equal(warn.mock.callCount(), 2);
    clock.advance(MINUTE_MS);
    for (const timer of timers.splice(0)) timer.fn();
    assert.equal(warn.mock.callCount(), 3);
    assert.deepEqual(warn.mock.calls[2]?.arguments[0], { dropped: { rate: 4 } });
  });
});

describe("retention", () => {
  let app: FastifyInstance;
  before(async () => {
    app = await createTestAppWithEnv({});
  });
  after(async () => {
    await closeTestApp(app);
  });

  const ttlSeconds = async (client: FastifyInstance) => {
    const res = (await client.prisma.$runCommandRaw({ listIndexes: "AnalyticsEvent" })) as {
      cursor: { firstBatch: Array<{ name: string; expireAfterSeconds?: number }> };
    };
    return res.cursor.firstBatch.find((i) => i.name === "ts_ttl")?.expireAfterSeconds;
  };

  test("a host that refuses collMod gets the index rebuilt with the new expiry", async () => {
    await app.prisma.analyticsEvent.create({ data: toRow({ event: "pageLoad" }) });
    const prisma = app.prisma;
    const commands: string[] = [];
    // The real database, except that collMod fails (as on a host that refuses it): it is sent
    // to a collection that does not exist, so the error is a real one from MongoDB
    const client: RawCommandClient = {
      $runCommandRaw: (command) => {
        const name = Object.keys(command)[0] ?? "";
        commands.push(name);
        if (name !== "collMod") return prisma.$runCommandRaw(command);
        return prisma.$runCommandRaw({ ...command, collMod: "NoSuchCollection" });
      },
    };
    const outcome = await ensureTtlIndex(client, {
      collection: "AnalyticsEvent",
      field: "ts",
      seconds: 3 * 86_400,
    });
    assert.deepEqual(commands, ["listIndexes", "collMod", "dropIndexes", "createIndexes"]);
    assert.equal(outcome.action, "rebuilt");
    assert.equal(await ttlSeconds(app), 3 * 86_400);
  });

  test("a drop that fails because the index is already gone still ends with the index", async () => {
    await app.prisma.analyticsEvent.create({ data: toRow({ event: "pageLoad" }) });
    const prisma = app.prisma;
    // collMod refused as above; the drop runs twice, as when another instance dropped it first,
    // so the second answer is a real IndexNotFound from MongoDB
    const client: RawCommandClient = {
      $runCommandRaw: (command) => {
        const name = Object.keys(command)[0] ?? "";
        if (name === "collMod") {
          return prisma.$runCommandRaw({ ...command, collMod: "NoSuchCollection" });
        }
        if (name === "dropIndexes") {
          return prisma.$runCommandRaw(command).then(() => prisma.$runCommandRaw(command));
        }
        return prisma.$runCommandRaw(command);
      },
    };
    const outcome = await ensureTtlIndex(client, {
      collection: "AnalyticsEvent",
      field: "ts",
      seconds: 4 * 86_400,
    });
    assert.equal(outcome.action, "rebuilt");
    assert.equal(await ttlSeconds(app), 4 * 86_400);
  });

  test("a drop that fails for another reason stops the rebuild with that error", async () => {
    const prisma = app.prisma;
    // Both collMod and dropIndexes go to a collection that does not exist: NamespaceNotFound
    const client: RawCommandClient = {
      $runCommandRaw: (command) => {
        const name = Object.keys(command)[0] ?? "";
        if (name === "collMod" || name === "dropIndexes") {
          return prisma.$runCommandRaw({ ...command, [name]: "NoSuchCollection" });
        }
        return prisma.$runCommandRaw(command);
      },
    };
    await app.prisma.analyticsEvent.create({ data: toRow({ event: "pageLoad" }) });
    await assert.rejects(
      ensureTtlIndex(client, { collection: "AnalyticsEvent", field: "ts", seconds: 5 * 86_400 }),
      /NamespaceNotFound|ns not found|does not exist/,
    );
  });

  test("an index left at 30 days is moved to the 8-day default at startup", async () => {
    await app.prisma.analyticsEvent.create({ data: toRow({ event: "pageLoad" }) });
    await app.prisma.$runCommandRaw({
      collMod: "AnalyticsEvent",
      index: { name: "ts_ttl", expireAfterSeconds: 30 * 86_400 },
    });
    const fresh = await createTestAppWithEnv({});
    try {
      assert.equal(await ttlSeconds(fresh), 8 * 86_400);
    } finally {
      await closeTestApp(fresh);
    }
  });
});
