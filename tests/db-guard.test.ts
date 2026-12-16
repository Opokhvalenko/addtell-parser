import assert from "node:assert/strict";
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { assertLocalRedis, assertLocalTestDatabase, REFUSAL_PREFIX } from "./db-guard.js";
import { createTestApp } from "./setup.js";

const LOCAL_URL = "mongodb://localhost:27019/adtell_test?replicaSet=rs0&directConnection=true";
const SECRET = "s3cr3t-pass";
// TEST-NET-3 (RFC 5737): never routable
const REMOTE_URL = `mongodb://admin:${SECRET}@203.0.113.1:27017/x`;
const BACKEND_ROOT = path.resolve(import.meta.dirname, "..");
// Far below "hangs on connect" (the driver waits 30 s), far above tsx startup on a slow runner
const SPAWN_TIMEOUT_MS = 15_000;
const REFUSED = { message: /^Refusing to run tests/ };

function runPreload(
  env: Record<string, string>,
  script = "",
  cwd = BACKEND_ROOT,
): SpawnSyncReturns<string> {
  // Absolute paths: the `.env` case runs in a temp folder with no node_modules
  return spawnSync(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), "--import", TEST_ENV_URL, "-e", script],
    { cwd, env: { ...process.env, ...env }, encoding: "utf8", timeout: SPAWN_TIMEOUT_MS },
  );
}

const TEST_ENV_URL = import.meta.resolve("./test-env.mjs");
const UPSTASH_URL = `rediss://default:${SECRET}@x.upstash.io:6379`;

describe("test database guard", () => {
  const allowed = [
    LOCAL_URL,
    "mongodb://127.0.0.1:27017/db",
    "mongodb://[::1]:27017/db",
    "mongodb://user:pass@localhost:27019/db",
    "mongodb://localhost:27017,127.0.0.1:27018/db?replicaSet=rs0",
  ];
  for (const url of allowed) {
    test(`allows ${url} with NODE_ENV=test`, () => {
      assert.doesNotThrow(() => assertLocalTestDatabase(url, "test"));
    });
  }

  // Each row is something the MongoDB driver would send to a non-local host (or cannot be read)
  const refusedUrls: ReadonlyArray<readonly [string, string | undefined]> = [
    ["remote host", REMOTE_URL],
    ["Atlas SRV", `mongodb+srv://user:${SECRET}@cluster0.example.mongodb.net/db`],
    ["SRV that names localhost", "mongodb+srv://localhost/db"],
    ["host that only starts with localhost", "mongodb://localhost.evil.example:27017/db"],
    ["seed list with a remote member", "mongodb://localhost:27017,db.example.com:27017/db"],
    ["seed list with a remote first member", "mongodb://db.example.com,localhost:27017/db"],
    ["seed list with ports", "mongodb://localhost:1,db.example.com:2/db"],
    [
      "'?' before the path hides the host from WHATWG URL",
      "mongodb://localhost?@db.example.com/db",
    ],
    ["seed list after '@' in credentials", "mongodb://u:p@x@localhost,db.example.com/db"],
    ["other scheme", "postgres://localhost:5432/db"],
    ["empty string", ""],
    ["unset", undefined],
    ["not a URL", "not a url"],
  ];
  for (const [label, url] of refusedUrls) {
    test(`refuses ${label}`, () => {
      assert.throws(() => assertLocalTestDatabase(url, "test"), REFUSED);
    });
  }

  for (const nodeEnv of ["development", "production", "", undefined]) {
    test(`refuses NODE_ENV=${String(nodeEnv)} even with a local URL`, () => {
      assert.throws(() => assertLocalTestDatabase(LOCAL_URL, nodeEnv), REFUSED);
    });
  }

  test("the error never contains credentials or the full URL", () => {
    assert.throws(
      () => assertLocalTestDatabase(REMOTE_URL, "test"),
      (error: unknown) =>
        error instanceof Error &&
        !error.message.includes(SECRET) &&
        !error.message.includes(REMOTE_URL) &&
        error.message.includes("203.0.113.1"),
    );
  });
});

describe("test-env.mjs preload", () => {
  const refusedEnvs: ReadonlyArray<readonly [string, Record<string, string>]> = [
    ["a remote DATABASE_URL", { NODE_ENV: "test", DATABASE_URL: REMOTE_URL }],
    [
      "an SRV DATABASE_URL",
      { NODE_ENV: "test", DATABASE_URL: `mongodb+srv://u:${SECRET}@c.example.net/db` },
    ],
    ["NODE_ENV=production", { NODE_ENV: "production", DATABASE_URL: LOCAL_URL }],
  ];
  for (const [label, env] of refusedEnvs) {
    test(`stops the process before any test loads with ${label}`, () => {
      const result = runPreload(env);

      assert.equal(result.error, undefined, "preload did not exit in time");
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes(REFUSAL_PREFIX), result.stderr);
      assert.ok(!result.stderr.includes(SECRET), "stderr leaks the password");
    });
  }

  test("lets a local DATABASE_URL through", () => {
    const result = runPreload({ NODE_ENV: "test", DATABASE_URL: LOCAL_URL });

    assert.equal(result.status, 0, result.stderr);
  });
});

describe("test Redis guard", () => {
  const allowed = [
    "redis://:adtell-test-only@localhost:6380",
    "redis://127.0.0.1:6380",
    "redis://[::1]:6380",
  ];
  for (const url of allowed) {
    test(`allows ${url}`, () => {
      assertLocalRedis(url);
    });
  }

  const refused: ReadonlyArray<readonly [string, string | undefined]> = [
    ["an Upstash host", UPSTASH_URL],
    ["localhost as the user name", `redis://localhost:${SECRET}@evil.example:6379`],
    ["localhost only in the fragment", "redis://evil.example#localhost"],
    ["a plain IP that is not local", "redis://203.0.113.1:6379"],
    ["another scheme", "http://localhost:6380"],
    ["an empty value", ""],
    ["no value", undefined],
  ];
  for (const [label, url] of refused) {
    test(`refuses ${label}, naming the host only`, () => {
      assert.throws(
        () => assertLocalRedis(url),
        (error: unknown) =>
          error instanceof Error &&
          error.message.startsWith(REFUSAL_PREFIX) &&
          !error.message.includes(SECRET),
      );
    });
  }

  test("the error names the host it refuses", () => {
    assert.throws(() => assertLocalRedis(UPSTASH_URL), /got host=x\.upstash\.io\)$/);
  });

  test("the preload stops the run before any test loads with a remote REDIS_TEST_URL", () => {
    const result = runPreload({ REDIS_TEST_URL: UPSTASH_URL });

    assert.equal(result.error, undefined, "preload did not exit in time");
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes("REDIS_TEST_URL must point to localhost"), result.stderr);
    assert.ok(!result.stderr.includes(SECRET), "stderr leaks the password");
  });

  test("REDIS_URL from the shell or a .env file never reaches the config of a test", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "adtell-redis-env-"));
    try {
      writeFileSync(path.join(dir, ".env"), `REDIS_URL=${UPSTASH_URL}\n`);
      const configUrl = import.meta.resolve("../src/config/index.ts");
      const script = `import(${JSON.stringify(configUrl)}).then((m) => process.stdout.write(JSON.stringify(m.loadConfig().REDIS_URL)))`;
      for (const shell of [{}, { REDIS_URL: UPSTASH_URL }]) {
        const result = runPreload(shell, script, dir);

        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, '""');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createTestApp without the preload", () => {
  test("refuses before building the app", async () => {
    const saved = process.env.DATABASE_URL;
    process.env.DATABASE_URL = REMOTE_URL;
    try {
      await assert.rejects(createTestApp(), REFUSED);
    } finally {
      // Assigning undefined to process.env stores the string "undefined"
      if (saved === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = saved;
    }
  });
});
