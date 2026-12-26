import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import {
  createLoadCache,
  type LoadCacheOptions,
  MAX_IN_FLIGHT_MS,
} from "../src/modules/analytics/load-cache.js";

const TTL_MS = 60_000;
const FAILURE_TTL_MS = 60_000;
const MAX_KEYS = 100;

function setup(overrides: Partial<LoadCacheOptions<string>> = {}) {
  let now = 1_000_000;
  let loads = 0;
  const cache = createLoadCache<string>({
    ttlMs: TTL_MS,
    failureTtlMs: FAILURE_TTL_MS,
    maxKeys: MAX_KEYS,
    now: () => now,
    ...overrides,
  });
  const ok = (key: string) =>
    cache.get(key, async () => {
      loads += 1;
      return `${key}#${loads}`;
    });
  const failing = (key: string) =>
    cache.get(key, async () => {
      loads += 1;
      throw new Error("down");
    });
  return {
    cache,
    ok,
    failing,
    loads: () => loads,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("createLoadCache", () => {
  test("the same key twice within the cache time loads once", async () => {
    const c = setup();
    assert.equal(await c.ok("a"), "a#1");
    c.advance(TTL_MS - 1);
    assert.equal(await c.ok("a"), "a#1");
    assert.equal(c.loads(), 1);
  });

  test("after the cache time it loads again", async () => {
    const c = setup();
    await c.ok("a");
    c.advance(TTL_MS);
    assert.equal(await c.ok("a"), "a#2");
  });

  test("different keys load separately", async () => {
    const c = setup();
    await c.ok("a");
    await c.ok("b");
    assert.equal(c.loads(), 2);
  });

  test("concurrent calls share one load in flight", async () => {
    const c = setup();
    await Promise.all([c.ok("a"), c.ok("a"), c.ok("a")]);
    assert.equal(c.loads(), 1);
  });

  test(`key ${MAX_KEYS + 1} evicts the oldest key only`, async () => {
    const c = setup();
    for (let i = 0; i <= MAX_KEYS; i++) await c.ok(`k${i}`);
    assert.equal(c.cache.size(), MAX_KEYS);
    await c.ok("k1"); // still cached
    assert.equal(c.loads(), MAX_KEYS + 1);
    await c.ok("k0"); // evicted: loads again
    assert.equal(c.loads(), MAX_KEYS + 2);
  });

  test("a failed load is kept for the failure time, then loaded once more", async () => {
    const c = setup();
    await assert.rejects(c.failing("a"), /down/);
    c.advance(FAILURE_TTL_MS - 1);
    await assert.rejects(c.ok("a"), /down/);
    assert.equal(c.loads(), 1);
    c.advance(1);
    assert.equal(await c.ok("a"), "a#2");
  });

  test("with no failure time a failed load is not kept", async () => {
    const c = setup({ failureTtlMs: 0 });
    await assert.rejects(c.failing("a"));
    assert.equal(await c.ok("a"), "a#2");
  });

  test("a load that never settles stops blocking the key after the in-flight limit", async () => {
    const c = setup({ ttlMs: 2 * MAX_IN_FLIGHT_MS });
    void c.cache.get("a", () => new Promise<string>(() => {}));
    c.advance(MAX_IN_FLIGHT_MS);
    assert.equal(await c.ok("a"), "a#1");
  });

  test("with no cache time, concurrent calls still share one load", async () => {
    const c = setup({ ttlMs: 0 });
    await Promise.all([c.ok("a"), c.ok("a")]);
    assert.equal(c.loads(), 1);
    await c.ok("a");
    assert.equal(c.loads(), 2);
  });

  test("a load slower than the cache time is still shared", async () => {
    let finish: (value: string) => void = () => {};
    const c = setup({ ttlMs: 1_000 });
    const first = c.cache.get(
      "a",
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    c.advance(MAX_IN_FLIGHT_MS - 1);
    const second = c.ok("a");
    finish("slow");
    assert.equal(await first, "slow");
    assert.equal(await second, "slow");
    assert.equal(c.loads(), 0);
  });

  test("a failure keepFailure refuses is not kept", async () => {
    const c = setup({ keepFailure: (err) => !(err instanceof RangeError) });
    await assert.rejects(c.cache.get("a", () => Promise.reject(new RangeError("refused"))));
    assert.equal(c.cache.size(), 0);
    assert.equal(await c.ok("a"), "a#1");
  });

  test("a value keepValue refuses reaches every caller of its load, then is not kept", async () => {
    const c = setup({ keepValue: (value) => !value.startsWith("big") });
    let finish: (value: string) => void = () => {};
    const load = () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      });
    const first = c.cache.get("big", load);
    const second = c.cache.get("big", load);
    finish("big value");
    assert.equal(await first, "big value");
    assert.equal(await second, "big value");
    assert.equal(c.cache.size(), 0);
    assert.equal(await c.ok("big"), "big#1", "loaded again on the next call");
  });

  test("a value keepValue accepts is kept for the cache time", async () => {
    const c = setup({ keepValue: (value) => !value.startsWith("big") });
    assert.equal(await c.ok("a"), "a#1");
    assert.equal(await c.ok("a"), "a#1");
    assert.equal(c.loads(), 1);
  });

  test("a refused value settling late does not drop the newer entry", async () => {
    const c = setup({ keepValue: (value) => value !== "refused" });
    let finish: (value: string) => void = () => {};
    const slow = c.cache.get(
      "a",
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    c.advance(MAX_IN_FLIGHT_MS);
    assert.equal(await c.ok("a"), "a#1"); // replaces the hung entry
    finish("refused");
    assert.equal(await slow, "refused");
    assert.equal(await c.ok("a"), "a#1", "the newer entry is still kept");
  });

  test("a stale load failing late does not drop the newer entry", async () => {
    const c = setup({ failureTtlMs: 0 });
    let fail: (err: Error) => void = () => {};
    const slow = c.cache.get(
      "a",
      () =>
        new Promise<string>((_, reject) => {
          fail = reject;
        }),
    );
    c.advance(TTL_MS);
    await c.ok("a"); // replaces the hung entry
    fail(new Error("late"));
    await assert.rejects(slow, /late/);
    assert.equal(await c.ok("a"), "a#1");
    assert.equal(c.loads(), 1);
  });

  test("the cache time starts when a slow load settles", async () => {
    const c = setup();
    const value = c.cache.get("a", async () => {
      c.advance(2 * TTL_MS); // the load took two cache times
      return "slow";
    });
    assert.equal(await value, "slow");
    assert.equal(await c.ok("a"), "slow");
  });
});
