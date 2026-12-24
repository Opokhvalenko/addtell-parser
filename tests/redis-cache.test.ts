import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { Redis } from "ioredis";
import {
  createRedisCache,
  createRedisGuard,
  REDIS_BREAKER_OPEN_MS,
  REDIS_CACHE_LOG_INTERVAL_MS,
  REDIS_DAILY_COMMAND_CAP,
  REDIS_MAX_CLOCK_SKEW_MS,
  REDIS_MAX_ENTRY_BYTES,
  type RedisCacheClient,
  type RedisGuard,
} from "../src/utils/redis-cache.js";
import { REDIS_TEST_URL } from "./redis-test-url.js";

const FRESH_MS = 60_000;
const KEEP_MS = 120_000;
const T0 = Date.UTC(2026, 11, 16, 12, 0, 0);
const DAY_MS = 86_400_000;
/** Far above a request that does not wait; a request that waits for the SET never gets there. */
const BLOCKED_GUARD_MS = 1_000;

type Value = { n: number };
const isValue = (value: unknown): value is Value =>
  typeof value === "object" &&
  value !== null &&
  Object.keys(value).length === 1 &&
  typeof (value as { n?: unknown }).n === "number";

function timeoutError(): Error {
  return new Error("Command timed out");
}
function serverError(): Error {
  const error = new Error("ERR max requests limit exceeded");
  error.name = "ReplyError";
  return error;
}

type Logged = Array<{ obj: object; msg: string }>;
function logger(): { log: { warn: (obj: object, msg: string) => void }; lines: Logged } {
  const lines: Logged = [];
  return { log: { warn: (obj, msg) => lines.push({ obj, msg }) }, lines };
}

/** UTF-8 bytes of the stored JSON `{ at, value }`, as the cache measures it. */
function entryBytes(at: number, value: unknown): number {
  return Buffer.byteLength(JSON.stringify({ at, value }));
}
/** An ASCII string whose entry stamped `at` is exactly REDIS_MAX_ENTRY_BYTES bytes. */
function edgeValue(at: number): string {
  return "x".repeat(REDIS_MAX_ENTRY_BYTES - entryBytes(at, ""));
}

/** A guard that allows every command and counts the calls it gets. */
function countingGuard(): RedisGuard & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    allow: () => {
      calls.push("allow");
      return true;
    },
    succeeded: () => calls.push("succeeded"),
    failed: () => calls.push("failed"),
  };
}

/** A spy client: records commands and answers from a map, or as `impl` says. */
function spyClient(impl: Partial<Pick<RedisCacheClient, "get" | "set">> = {}) {
  const data = new Map<string, string>();
  const calls: string[] = [];
  const client: RedisCacheClient & { status: string } = {
    status: "ready",
    get: async (key) => {
      calls.push(`get ${key}`);
      return impl.get ? impl.get(key) : (data.get(key) ?? null);
    },
    set: async (key, value, unit, ttl) => {
      calls.push(`set ${key}`);
      if (impl.set) return impl.set(key, value, unit, ttl);
      data.set(key, value);
      return "OK";
    },
  };
  return { client, data, calls };
}

describe("Redis guard", () => {
  let clock = T0;
  const now = () => clock;
  beforeEach(() => {
    clock = T0;
  });

  test("a command while not connected is skipped and not counted as a failure", () => {
    const guard = createRedisGuard({ now });
    for (const status of ["wait", "connecting", "connect", "reconnecting", "end"]) {
      assert.equal(guard.allow(status), false, status);
    }
    guard.failed(timeoutError());
    guard.failed(timeoutError());
    assert.equal(guard.allow("ready"), true, "two failures do not open the breaker");
  });

  test("3 timeouts in a row open the breaker: the 4th command is not sent", () => {
    const guard = createRedisGuard({ now });
    for (let i = 0; i < 3; i += 1) {
      assert.equal(guard.allow("ready"), true);
      guard.failed(timeoutError());
    }
    assert.equal(guard.allow("ready"), false);
  });

  test("server error replies count like timeouts; other errors do not", () => {
    const counted = createRedisGuard({ now });
    for (let i = 0; i < 3; i += 1) counted.failed(serverError());
    assert.equal(counted.allow("ready"), false);

    const ignored = createRedisGuard({ now });
    for (let i = 0; i < 5; i += 1) ignored.failed(new Error("Connection is closed."));
    assert.equal(ignored.allow("ready"), true);
  });

  test("a success in between resets the count", () => {
    const guard = createRedisGuard({ now });
    guard.failed(timeoutError());
    guard.failed(timeoutError());
    guard.succeeded();
    guard.failed(timeoutError());
    guard.failed(timeoutError());
    assert.equal(guard.allow("ready"), true);
  });

  function opened(): RedisGuard {
    const guard = createRedisGuard({ now });
    for (let i = 0; i < 3; i += 1) guard.failed(timeoutError());
    return guard;
  }

  test("after the open time exactly one probe is sent", () => {
    const guard = opened();
    clock += REDIS_BREAKER_OPEN_MS - 1;
    assert.equal(guard.allow("ready"), false);
    clock += 1;
    assert.equal(guard.allow("ready"), true, "the probe");
    assert.equal(guard.allow("ready"), false, "a second command while the probe runs");
  });

  test("a failed probe opens the breaker again at once", () => {
    const guard = opened();
    clock += REDIS_BREAKER_OPEN_MS;
    assert.equal(guard.allow("ready"), true);
    guard.failed(timeoutError());
    assert.equal(guard.allow("ready"), false);
    clock += REDIS_BREAKER_OPEN_MS - 1;
    assert.equal(guard.allow("ready"), false);
    clock += 1;
    assert.equal(guard.allow("ready"), true);
  });

  test("a good probe closes the breaker", () => {
    const guard = opened();
    clock += REDIS_BREAKER_OPEN_MS;
    assert.equal(guard.allow("ready"), true);
    guard.succeeded();
    assert.equal(guard.allow("ready"), true);
    assert.equal(guard.allow("ready"), true);
  });

  test("a late answer of a command sent before the breaker opened", () => {
    // Allowed while closed, answered while open: a success closes it (Redis did answer)
    const closes = opened();
    closes.succeeded();
    assert.equal(closes.allow("ready"), true);
    assert.equal(closes.allow("ready"), true, "closed, not half-open");
    // A late timeout does not extend the open time: the probe still goes at openMs
    const stays = opened();
    clock += REDIS_BREAKER_OPEN_MS - 1;
    stays.failed(timeoutError());
    assert.equal(stays.allow("ready"), false);
    clock += 1;
    assert.equal(stays.allow("ready"), true, "the probe");
    assert.equal(stays.allow("ready"), false, "only one");
  });

  test("the daily cap stops at 10,000 commands, reports once and resets at midnight UTC", () => {
    let reported = 0;
    clock = Date.UTC(2026, 11, 16, 23, 59, 0);
    const guard = createRedisGuard({
      now,
      onCapReached: () => {
        reported += 1;
      },
    });
    for (let i = 0; i < REDIS_DAILY_COMMAND_CAP; i += 1) {
      assert.equal(guard.allow("ready"), true, `command ${i + 1}`);
    }
    assert.equal(guard.allow("ready"), false);
    assert.equal(guard.allow("ready"), false);
    assert.equal(reported, 1);

    clock = Date.UTC(2026, 11, 17, 0, 0, 0);
    assert.equal(guard.allow("ready"), true);
  });

  test("a skipped command does not count against the cap", () => {
    const guard = createRedisGuard({ now, dailyCap: 2 });
    guard.allow("connecting");
    guard.allow("connecting");
    assert.equal(guard.allow("ready"), true);
    assert.equal(guard.allow("ready"), true);
    assert.equal(guard.allow("ready"), false);
  });
});

describe("Redis cache with a spy client", () => {
  let clock = T0;
  const now = () => clock;
  beforeEach(() => {
    clock = T0;
  });

  function cacheWith(client: RedisCacheClient, log = logger().log) {
    return createRedisCache<Value>({
      client,
      namespace: "adtell:test:spy",
      freshMs: FRESH_MS,
      keepMs: KEEP_MS,
      guard: createRedisGuard({ now }),
      log,
      now,
    });
  }

  test("a GET that times out is a miss: the store answers", async () => {
    const { client } = spyClient({ get: async () => Promise.reject(timeoutError()) });
    const cache = cacheWith(client);
    assert.deepEqual(await cache.through("k", async () => ({ n: 1 }), isValue), { n: 1 });
    await cache.settled();
  });

  test("before a load, onNotFresh gets what the one GET found (a kept value or nothing)", async () => {
    const { client, data, calls } = spyClient();
    const cache = cacheWith(client);
    const seen: Array<Value | undefined> = [];
    const onNotFresh = (kept: Value | undefined) => seen.push(kept);
    const failing = async (): Promise<Value> => Promise.reject(new Error("store down"));

    await assert.rejects(cache.through("k", failing, isValue, onNotFresh));
    data.set("adtell:test:spy:k", JSON.stringify({ at: clock - FRESH_MS, value: { n: 7 } }));
    await assert.rejects(cache.through("k", failing, isValue, onNotFresh));
    assert.deepEqual(seen, [undefined, { n: 7 }]);
    assert.deepEqual(calls, ["get adtell:test:spy:k", "get adtell:test:spy:k"], "one GET each");

    data.set("adtell:test:spy:k", JSON.stringify({ at: clock, value: { n: 8 } }));
    assert.deepEqual(await cache.through("k", failing, isValue, onNotFresh), { n: 8 });
    assert.equal(seen.length, 2, "a fresh hit does not call it");
  });

  describe("a per-call policy", () => {
    const KEY = "adtell:test:spy:k";
    const sets = (calls: string[]) => calls.filter((call) => call.startsWith("set "));

    test("keep decides per loaded value whether it is written", async () => {
      const { client, calls } = spyClient();
      const cache = cacheWith(client);
      const keep = (value: Value) => value.n > 0;
      assert.deepEqual(
        await cache.through("k", async () => ({ n: 0 }), isValue, undefined, { keep }),
        { n: 0 },
        "a value not kept is still the answer",
      );
      await cache.settled();
      assert.deepEqual(sets(calls), [], "keep false: no SET");
      await cache.through("k", async () => ({ n: 2 }), isValue, undefined, { keep });
      await cache.settled();
      assert.deepEqual(sets(calls), [`set ${KEY}`], "keep true: one SET");
    });

    test("keep gets the `at` the entry is stamped with", async () => {
      const { client, data } = spyClient();
      const cache = cacheWith(client);
      const seenAt: number[] = [];
      const keep = (_value: Value, at: number) => {
        seenAt.push(at);
        return true;
      };
      // The load moves the clock: the stamp is the time the load ended, as without a policy
      await cache.through(
        "k",
        async () => {
          clock += 7;
          return { n: 3 };
        },
        isValue,
        undefined,
        { keep },
      );
      await cache.settled();
      const stored = JSON.parse(data.get(KEY) ?? "null") as { at: number } | null;
      assert.deepEqual(seenAt, [T0 + 7], "keep sees the load's end time");
      assert.equal(stored?.at, T0 + 7, "the entry carries the same at");
    });

    test("freshMs gets the entry's `at` and decides whether it is fresh", async () => {
      const { client, data } = spyClient();
      const cache = cacheWith(client);
      const loadedAt = clock - 10;
      data.set(KEY, JSON.stringify({ at: loadedAt, value: { n: 7 } }));
      const seenAt: number[] = [];
      const short = (at: number) => {
        seenAt.push(at);
        return 10;
      };
      let loads = 0;
      const load = async () => {
        loads += 1;
        return { n: 1 };
      };

      assert.deepEqual(await cache.through("k", load, isValue), { n: 7 }, "default: fresh");
      assert.equal(loads, 0, "no policy: served as today");
      data.set(KEY, JSON.stringify({ at: loadedAt, value: { n: 7 } }));
      assert.deepEqual(await cache.through("k", load, isValue, undefined, { freshMs: short }), {
        n: 1,
      });
      assert.equal(loads, 1, "10 ms after the load at a 10 ms freshness: not fresh");
      assert.deepEqual(seenAt, [loadedAt], "freshMs is called with the entry's at");
      await cache.settled();
    });

    test("read applies the per-call freshness too", async () => {
      const { client, data } = spyClient();
      const cache = cacheWith(client);
      data.set(KEY, JSON.stringify({ at: clock, value: { n: 7 } }));
      assert.equal((await cache.read("k", isValue))?.fresh, true, "default freshness");
      const read = await cache.read("k", isValue, { freshMs: () => 0 });
      assert.deepEqual(read?.value, { n: 7 }, "still valid: kept for a fallback");
      assert.equal(read?.fresh, false, "freshMs 0: not fresh");
    });
  });

  test("while not connected nothing is sent and the store answers", async () => {
    const { client, calls } = spyClient();
    client.status = "reconnecting";
    const cache = cacheWith(client);
    assert.deepEqual(await cache.through("k", async () => ({ n: 2 }), isValue), { n: 2 });
    await cache.settled();
    assert.deepEqual(calls, []);
  });

  test("after 3 timeouts the breaker spares Redis: the next request sends nothing", async () => {
    const { client, calls } = spyClient({ get: async () => Promise.reject(timeoutError()) });
    const cache = cacheWith(client);
    for (let i = 0; i < 3; i += 1) await cache.read("k", isValue);
    const sent = calls.length;
    assert.equal(await cache.read("k", isValue), undefined);
    assert.equal(calls.length, sent);
  });

  test("a failing SET does not fail the request and leaves no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { client } = spyClient({ set: async () => Promise.reject(serverError()) });
      const cache = cacheWith(client);
      assert.deepEqual(await cache.through("k", async () => ({ n: 3 }), isValue), { n: 3 });
      await cache.settled();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("a SET is not awaited by the request", async () => {
    let release: () => void = () => undefined;
    const { client } = spyClient({
      set: () =>
        new Promise((resolve) => {
          release = () => resolve("OK");
        }),
    });
    const cache = cacheWith(client);
    // The SET never settles until released: a request that waited for it would not answer
    const answer = await Promise.race([
      cache.through("k", async () => ({ n: 4 }), isValue),
      new Promise((resolve) => setTimeout(() => resolve("still waiting"), BLOCKED_GUARD_MS)),
    ]);
    assert.deepEqual(answer, { n: 4 });
    let settled = false;
    const waiting = cache.settled().then(() => {
      settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false, "settled() waits for the write");
    release();
    await waiting;
    assert.equal(settled, true);
  });

  test("errors are logged with the code only, at most once a minute", async () => {
    const { log, lines } = logger();
    const { client } = spyClient({
      get: async () => Promise.reject(new Error("Command timed out")),
      set: async () => Promise.reject(serverError()),
    });
    const cache = cacheWith(client, log);
    await cache.read("secret-key-sentinel", isValue);
    await cache.read("secret-key-sentinel", isValue);
    assert.equal(lines.length, 1);
    assert.deepEqual(lines[0]?.obj, { op: "get", code: "TIMEOUT" });

    // A minute later the next failure is logged (2 failures so far: the breaker is still closed)
    clock += REDIS_CACHE_LOG_INTERVAL_MS;
    cache.write("secret-key-sentinel", { n: 1 });
    await cache.settled();
    assert.equal(lines.length, 2);
    assert.deepEqual(lines[1]?.obj, { op: "set", code: "ReplyError" });
    assert.ok(!JSON.stringify(lines).includes("secret-key-sentinel"));
  });
});

describe("Redis cache entry size cap", () => {
  let clock = T0;
  const now = () => clock;
  beforeEach(() => {
    clock = T0;
  });
  const TOO_LARGE = "[redis] cache value too large, not written";

  function stringCache(
    client: RedisCacheClient,
    opts: { guard?: RedisGuard; log?: ReturnType<typeof logger>["log"] } = {},
  ) {
    return createRedisCache<string>({
      client,
      namespace: "adtell:test:size",
      freshMs: FRESH_MS,
      keepMs: KEEP_MS,
      guard: opts.guard ?? createRedisGuard({ now }),
      log: opts.log ?? logger().log,
      now,
    });
  }
  const isString = (value: unknown): value is string => typeof value === "string";

  test("the cap is 64 KB: the database is shared with ServiceDesk, eviction off", () => {
    assert.equal(REDIS_MAX_ENTRY_BYTES, 64 * 1024);
  });

  test("the cap counts UTF-8 bytes of the JSON, not string length", async () => {
    const { client, calls } = spyClient();
    const cache = stringCache(client);
    // 2 bytes per character: under the cap in length, over it in bytes
    const accented = "é".repeat(REDIS_MAX_ENTRY_BYTES / 2);
    // Each quote is escaped in the JSON: the value's length is under the cap, its JSON is over
    const quotes = '"'.repeat(REDIS_MAX_ENTRY_BYTES / 2);
    // Booleans only: a failing assert must not print a 64 KB string
    assert.equal(JSON.stringify({ at: T0, value: accented }).length < REDIS_MAX_ENTRY_BYTES, true);
    assert.equal(quotes.length < REDIS_MAX_ENTRY_BYTES, true);
    assert.equal(entryBytes(T0, accented) > REDIS_MAX_ENTRY_BYTES, true);
    assert.equal(entryBytes(T0, quotes) > REDIS_MAX_ENTRY_BYTES, true);
    cache.write("accented", accented, T0);
    cache.write("quotes", quotes, T0);
    cache.write("small", "x", T0);
    await cache.settled();
    assert.deepEqual(calls, ["set adtell:test:size:small"]);
  });

  test("a skipped write sends no command and leaves the guard alone", async () => {
    const { client, calls } = spyClient();
    const guard = countingGuard();
    const cache = stringCache(client, { guard });
    cache.write("big", `${edgeValue(T0)}x`, T0);
    await cache.settled();
    assert.deepEqual(calls, []);
    assert.deepEqual(guard.calls, []);
  });

  test("a skipped write costs no command of the daily cap", async () => {
    const { client, calls } = spyClient();
    const cache = stringCache(client, { guard: createRedisGuard({ now, dailyCap: 1 }) });
    cache.write("big", `${edgeValue(T0)}x`, T0);
    cache.write("small", "x", T0);
    await cache.settled();
    assert.deepEqual(calls, ["set adtell:test:size:small"]);
  });

  test("a skipped write is logged with sizes only, at most once a minute", async () => {
    const { log, lines } = logger();
    const { client } = spyClient();
    const cache = stringCache(client, { log });
    const big = `${edgeValue(T0)}x`;
    cache.write("secret-key-sentinel", big, T0);
    cache.write("secret-key-sentinel", big, T0);
    assert.deepEqual(lines, [
      {
        obj: { op: "set", bytes: REDIS_MAX_ENTRY_BYTES + 1, limitBytes: REDIS_MAX_ENTRY_BYTES },
        msg: TOO_LARGE,
      },
    ]);
    clock += REDIS_CACHE_LOG_INTERVAL_MS;
    cache.write("secret-key-sentinel", big, T0);
    assert.equal(lines.length, 2);
    assert.ok(!JSON.stringify(lines).includes("secret-key-sentinel"));
    assert.ok(!JSON.stringify(lines).includes("xxxx"));
  });

  test("a skip and a command error have their own log gates (error first)", async () => {
    const { log, lines } = logger();
    const { client } = spyClient({ get: async () => Promise.reject(timeoutError()) });
    const cache = stringCache(client, { log });
    await cache.read("k", isString);
    cache.write("big", `${edgeValue(T0)}x`, T0);
    assert.deepEqual(
      lines.map((line) => line.msg),
      ["[redis] cache command failed", TOO_LARGE],
    );
  });

  test("a skip and a command error have their own log gates (skip first)", async () => {
    const { log, lines } = logger();
    const { client } = spyClient({ get: async () => Promise.reject(timeoutError()) });
    const cache = stringCache(client, { log });
    cache.write("big", `${edgeValue(T0)}x`, T0);
    await cache.read("k", isString);
    assert.deepEqual(
      lines.map((line) => line.msg),
      [TOO_LARGE, "[redis] cache command failed"],
    );
  });

  test("an empty result is far under the cap and is written as before", async () => {
    const { client, calls } = spyClient();
    const cache = createRedisCache<string[]>({
      client,
      namespace: "adtell:test:size",
      freshMs: FRESH_MS,
      keepMs: KEEP_MS,
      guard: createRedisGuard({ now }),
      log: logger().log,
      now,
    });
    cache.write("empty", [], T0);
    await cache.settled();
    assert.deepEqual(calls, ["set adtell:test:size:empty"]);
  });

  test("through() still answers with an over-cap value and writes nothing", async () => {
    const { client, calls } = spyClient();
    const cache = stringCache(client);
    const big = `${edgeValue(T0)}x`;
    // A boolean: a failing assert must not print a 64 KB string
    assert.equal((await cache.through("k", async () => big, isString)) === big, true);
    await cache.settled();
    assert.deepEqual(calls, ["get adtell:test:size:k"]);
  });
});

describe("Redis cache against the test Redis", () => {
  let redis: Redis;
  let clock = T0;
  const now = () => clock;
  const run = randomUUID();

  before(async () => {
    redis = new Redis(REDIS_TEST_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
    await redis.connect();
  });
  after(async () => {
    const keys = await redis.keys(`adtell:test:cache:${run}:*`);
    if (keys.length > 0) await redis.del(...keys);
    await redis.quit();
  });
  beforeEach(() => {
    clock = T0;
  });

  function cacheIn(namespace: string) {
    return createRedisCache<Value>({
      client: redis,
      namespace: `adtell:test:cache:${run}:${namespace}`,
      freshMs: FRESH_MS,
      keepMs: KEEP_MS,
      guard: createRedisGuard({ now }),
      log: logger().log,
      now,
    });
  }
  const keyOf = (namespace: string, key: string) => `adtell:test:cache:${run}:${namespace}:${key}`;

  test("a miss loads once and writes { at, value } with a TTL; then it is a hit", async () => {
    const cache = cacheIn("hit");
    let loads = 0;
    const load = async () => {
      loads += 1;
      return { n: 7 };
    };
    assert.deepEqual(await cache.through("k", load, isValue), { n: 7 });
    await cache.settled();
    assert.equal(await redis.get(keyOf("hit", "k")), JSON.stringify({ at: T0, value: { n: 7 } }));
    const ttl = await redis.pttl(keyOf("hit", "k"));
    assert.ok(ttl > 0 && ttl <= KEEP_MS, `PTTL ${ttl}`);

    assert.deepEqual(await cache.through("k", load, isValue), { n: 7 });
    assert.equal(loads, 1);
  });

  test("fresh until freshMs after the load: one ms before is a hit, at freshMs a miss", async () => {
    const cache = cacheIn("fresh");
    let loads = 0;
    const load = async () => ({ n: ++loads });
    await cache.through("k", load, isValue);
    await cache.settled();

    clock = T0 + FRESH_MS - 1;
    assert.deepEqual(await cache.through("k", load, isValue), { n: 1 });
    clock = T0 + FRESH_MS;
    assert.deepEqual(await cache.through("k", load, isValue), { n: 2 });
    await cache.settled();
    assert.equal(JSON.parse((await redis.get(keyOf("fresh", "k"))) ?? "").at, T0 + FRESH_MS);
  });

  test("a kept but not fresh entry is still readable for a fallback", async () => {
    const cache = cacheIn("kept");
    cache.write("k", { n: 5 });
    await cache.settled();
    clock = T0 + FRESH_MS + 1;
    assert.deepEqual(await cache.read("k", isValue), { at: T0, value: { n: 5 }, fresh: false });
  });

  test("an entry stamped in the future beyond the skew is invalid", async () => {
    const cache = cacheIn("skew");
    await redis.set(
      keyOf("skew", "far"),
      JSON.stringify({ at: T0 + REDIS_MAX_CLOCK_SKEW_MS + 1, value: { n: 1 } }),
    );
    await redis.set(
      keyOf("skew", "near"),
      JSON.stringify({ at: T0 + REDIS_MAX_CLOCK_SKEW_MS, value: { n: 1 } }),
    );
    assert.equal(await cache.read("far", isValue), undefined);
    assert.equal((await cache.read("near", isValue))?.fresh, true);
  });

  const bad = [
    ["not JSON", "not json"],
    ["JSON null", "null"],
    ["no at", JSON.stringify({ value: { n: 1 } })],
    ["at as a string", JSON.stringify({ at: "x", value: { n: 1 } })],
    ["no value", JSON.stringify({ at: T0 })],
    ["a value of the wrong shape", JSON.stringify({ at: T0, value: { from: 1 } })],
  ] as const;
  for (const [name, raw] of bad) {
    test(`${name} is a miss: the store answers and the key is overwritten`, async () => {
      const cache = cacheIn("bad");
      await redis.set(keyOf("bad", "k"), raw);
      let loads = 0;
      assert.deepEqual(
        await cache.through(
          "k",
          async () => {
            loads += 1;
            return { n: 9 };
          },
          isValue,
        ),
        { n: 9 },
      );
      await cache.settled();
      assert.equal(loads, 1);
      assert.equal(await redis.get(keyOf("bad", "k")), JSON.stringify({ at: T0, value: { n: 9 } }));
    });
  }

  test("a failed load is thrown and nothing is written", async () => {
    const cache = cacheIn("fail");
    await assert.rejects(
      cache.through("k", async () => Promise.reject(new Error("store down")), isValue),
      /store down/,
    );
    await cache.settled();
    assert.equal(await redis.exists(keyOf("fail", "k")), 0);
  });

  test("an entry of exactly REDIS_MAX_ENTRY_BYTES is written, one byte more is not", async () => {
    const cache = createRedisCache<string>({
      client: redis,
      namespace: `adtell:test:cache:${run}:big`,
      freshMs: FRESH_MS,
      keepMs: KEEP_MS,
      guard: createRedisGuard({ now }),
      log: logger().log,
      now,
    });
    const edge = edgeValue(T0);
    assert.equal(entryBytes(T0, edge), REDIS_MAX_ENTRY_BYTES);
    cache.write("edge", edge, T0);
    cache.write("over", `${edge}x`, T0);
    cache.write("small", "x", T0);
    await cache.settled();
    assert.equal(await redis.exists(keyOf("big", "edge")), 1);
    assert.equal(await redis.exists(keyOf("big", "over")), 0);
    assert.equal(await redis.exists(keyOf("big", "small")), 1);
  });

  test("two namespaces do not see each other's keys", async () => {
    const a = cacheIn("ns-a");
    const b = cacheIn("ns-b");
    a.write("k", { n: 1 });
    await a.settled();
    assert.equal(await b.read("k", isValue), undefined);
    assert.equal((await a.read("k", isValue))?.value.n, 1);
  });

  test("the day changes nothing for the entry: only freshness counts", async () => {
    const cache = cacheIn("day");
    cache.write("k", { n: 1 });
    await cache.settled();
    clock = T0 + DAY_MS;
    assert.equal((await cache.read("k", isValue))?.fresh, false);
  });
});
