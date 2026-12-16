import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { loadConfig } from "../src/config/index.js";
import { checkRedisConfig, parseRedisUrl } from "../src/config/redis.js";

/** Must never appear in an error: it stands for a real password (random, so no secret literal). */
const PASSWORD_SENTINEL = `pw-${randomUUID()}`;

/** Runs `fn` with `overrides` in process.env, then puts the previous values back. */
function withEnv<T>(overrides: Record<string, string>, fn: () => T): T {
  const previous = Object.fromEntries(Object.keys(overrides).map((k) => [k, process.env[k]]));
  Object.assign(process.env, overrides);
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** The error `fn` throws; fails the test when it does not throw. */
function errorOf(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof Error);
    return error;
  }
  assert.fail("expected an error");
}

describe("parseRedisUrl", () => {
  test("unset, empty and blank values mean no Redis", () => {
    assert.equal(parseRedisUrl(undefined), null);
    assert.equal(parseRedisUrl(""), null);
    assert.equal(parseRedisUrl("   "), null);
  });

  test("splits a plain URL into host and port, with no credentials and no TLS", () => {
    assert.deepEqual(parseRedisUrl("redis://localhost:6380"), {
      host: "localhost",
      port: 6380,
      username: undefined,
      password: undefined,
      tls: false,
    });
  });

  test("the port defaults to 6379 and a trailing slash is allowed", () => {
    assert.equal(parseRedisUrl("rediss://cache.example.com/")?.port, 6379);
  });

  test("decodes a percent-encoded password with % @ and /", () => {
    const target = parseRedisUrl("rediss://default:p%25w%40rd%2Fx@x.upstash.io:6379");
    assert.deepEqual(target, {
      host: "x.upstash.io",
      port: 6379,
      username: "default",
      password: "p%w@rd/x",
      tls: true,
    });
  });

  test("an IPv6 host is passed on without brackets", () => {
    assert.equal(parseRedisUrl("redis://[::1]:6380")?.host, "::1");
  });

  test("the host after the userinfo is the host, not a name inside the userinfo", () => {
    assert.equal(parseRedisUrl("redis://localhost@evil.example:6379")?.host, "evil.example");
  });

  const invalid = [
    ["another scheme", `http://user:${PASSWORD_SENTINEL}@x`],
    ["not a URL", `not a url ${PASSWORD_SENTINEL}`],
    ["no host", "redis://"],
    ["no host, only credentials", `redis://:${PASSWORD_SENTINEL}@`],
    ["a database path", `redis://:${PASSWORD_SENTINEL}@x:6379/0`],
    ["a query", `rediss://:${PASSWORD_SENTINEL}@x:6379?tls=false`],
    ["a fragment", `rediss://:${PASSWORD_SENTINEL}@x:6379#frag`],
    ["bad percent-encoding", `rediss://:${PASSWORD_SENTINEL}%E0%A4%A@x:6379`],
  ] as const;
  for (const [name, raw] of invalid) {
    test(`refuses ${name}, naming the variable and not the value`, () => {
      const error = errorOf(() => parseRedisUrl(raw));
      assert.match(error.message, /^REDIS_URL /);
      assert.ok(!error.message.includes(PASSWORD_SENTINEL), error.message);
    });
  }
});

describe("checkRedisConfig", () => {
  test("production refuses a connection without TLS", () => {
    const error = errorOf(() =>
      checkRedisConfig({
        NODE_ENV: "production",
        REDIS_URL: `redis://:${PASSWORD_SENTINEL}@x.upstash.io:6379`,
      }),
    );
    assert.equal(error.message, "REDIS_URL must use rediss:// (TLS) in production");
  });

  test("production accepts rediss://, and no Redis at all", () => {
    checkRedisConfig({ NODE_ENV: "production", REDIS_URL: "rediss://x.upstash.io:6379" });
    checkRedisConfig({ NODE_ENV: "production", REDIS_URL: "" });
    checkRedisConfig({ NODE_ENV: "production" });
  });

  test("outside production a plain local Redis is fine", () => {
    checkRedisConfig({ NODE_ENV: "development", REDIS_URL: "redis://localhost:6380" });
    checkRedisConfig({ NODE_ENV: "test", REDIS_URL: "redis://localhost:6380" });
  });
});

describe("Redis settings at start", () => {
  test("the default freshness is 30 minutes and an empty REDIS_URL loads", () => {
    const config = withEnv({ REDIS_URL: "", REDIS_CACHE_FRESH_MS: "" }, () => {
      delete process.env.REDIS_CACHE_FRESH_MS;
      return loadConfig();
    });
    assert.equal(config.REDIS_CACHE_FRESH_MS, 1_800_000);
    assert.equal(parseRedisUrl(config.REDIS_URL), null);
  });

  test("0 turns the Redis cache off and is accepted", () => {
    const config = withEnv({ REDIS_CACHE_FRESH_MS: "0" }, () => loadConfig());
    assert.equal(config.REDIS_CACHE_FRESH_MS, 0);
  });

  for (const value of ["-1", "", "86400001", "soon"]) {
    test(`REDIS_CACHE_FRESH_MS=${JSON.stringify(value)} stops the start`, () => {
      const error = errorOf(() => withEnv({ REDIS_CACHE_FRESH_MS: value }, () => loadConfig()));
      assert.match(error.message, /REDIS_CACHE_FRESH_MS/);
    });
  }

  test("a bad REDIS_URL stops the start without showing the password", () => {
    const error = errorOf(() =>
      withEnv({ REDIS_URL: `http://user:${PASSWORD_SENTINEL}@x` }, () => loadConfig()),
    );
    assert.match(error.message, /^REDIS_URL /);
    assert.ok(!error.message.includes(PASSWORD_SENTINEL));
  });

  test("production with redis:// stops the start", () => {
    const error = errorOf(() =>
      withEnv(
        {
          NODE_ENV: "production",
          COOKIE_SECURE: "true",
          REDIS_URL: `redis://:${PASSWORD_SENTINEL}@x.upstash.io:6379`,
        },
        () => loadConfig(),
      ),
    );
    assert.equal(error.message, "REDIS_URL must use rediss:// (TLS) in production");
  });
});
