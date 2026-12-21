import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  checkDatabaseConfig,
  databaseHosts,
  isLocalDatabaseUrl,
  remoteHostsLabel,
} from "../src/config/database.js";

const SECRET = "s3cr3t-pass";
const GUARD_MESSAGE = "DATABASE_URL must point to a local database outside production";
const BACKEND_ROOT = path.resolve(import.meta.dirname, "..");
const SERVER_ENTRY = path.join(BACKEND_ROOT, "src/index.ts");
const CONFIG_URL = pathToFileURL(path.join(BACKEND_ROOT, "src/config/index.ts")).href;
// The whole server import graph under tsx on a loaded runner; a guard that does not fire would
// hang on connect instead
const SPAWN_TIMEOUT_MS = 60_000;
const ATLAS_LIKE_URL = `mongodb+srv://user:${SECRET}@cluster.invalid/adtell`;
/** Every variable the server requires, nothing from the developer's shell or `.env`. */
const MINIMAL_ENV = {
  PATH: process.env.PATH ?? "",
  JWT_SECRET: "j".repeat(32),
  COOKIE_SECRET: "c".repeat(32),
  DATABASE_URL: ATLAS_LIKE_URL,
};

// A temp cwd: env-schema reads `.env` from the cwd, and the developer's one must not leak in
const emptyCwd = mkdtempSync(path.join(tmpdir(), "adtell-db-guard-"));
after(() => rmSync(emptyCwd, { recursive: true, force: true }));

/** Runs `args` under tsx in its own process from the empty temp folder. */
function runNode(env: Record<string, string>, args: string[]) {
  const res = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), ...args], {
    cwd: emptyCwd,
    env,
    encoding: "utf8",
    timeout: SPAWN_TIMEOUT_MS,
  });
  const failure = res.error ? ` (${res.error.message})` : "";
  return {
    code: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    why: `status=${res.status} signal=${res.signal}${failure}\n${res.stdout}\n${res.stderr}`,
  };
}

describe("start-up guard (the real server entry)", () => {
  for (const nodeEnv of ["development", "test", undefined]) {
    test(`NODE_ENV=${nodeEnv ?? "unset"} with a remote database exits before connecting`, () => {
      const env: Record<string, string> = { ...MINIMAL_ENV };
      if (nodeEnv !== undefined) env.NODE_ENV = nodeEnv;
      const res = runNode(env, [SERVER_ENTRY]);
      assert.equal(res.code, 1, res.why);
      // The last line: Node may print its own warnings to stderr first
      assert.ok(
        res.stderr.endsWith(
          `\nfailed to start: ${GUARD_MESSAGE} (got not a plain mongodb:// URL)\n`,
        ) || res.stderr === `failed to start: ${GUARD_MESSAGE} (got not a plain mongodb:// URL)\n`,
        res.why,
      );
      const output = res.stdout + res.stderr;
      assert.ok(!output.includes(SECRET), output);
      assert.ok(!output.includes("Prisma connected"), output);
    });
  }

  test("NODE_ENV=production loads the same remote URL", () => {
    const script = `const { loadConfig } = await import(${JSON.stringify(CONFIG_URL)});
process.stdout.write(loadConfig().NODE_ENV + "\\n");`;
    const res = runNode({ ...MINIMAL_ENV, NODE_ENV: "production" }, [
      "--input-type=module",
      "-e",
      script,
    ]);
    assert.equal(res.code, 0, res.why);
    assert.equal(res.stdout, "production\n");
  });
});

describe("databaseHosts", () => {
  test("reads the hosts the Mongo driver connects to", () => {
    const cases: [string, string[] | null][] = [
      ["mongodb://localhost:27018/adtell_dev", ["localhost"]],
      [`mongodb://admin:${SECRET}@db.example:27017/x`, ["db.example"]],
      ["mongodb://[::1]:27018,127.0.0.1/x?replicaSet=rs0", ["[::1]", "127.0.0.1"]],
      ["mongodb://localhost", ["localhost"]],
      // credentials end at the last "@"
      ["mongodb://a@b@evil.example/x", ["evil.example"]],
      ["mongodb://localhost?@evil.example/x", null],
      // clients disagree on an "@" after the first "/": the Node driver would connect to evil
      ["mongodb://localhost/@evil.example/x", null],
      ["mongodb://localhost:27017/@evil.example/db", null],
      ["mongodb://u:p@localhost#@evil.example/x", null],
      ["mongodb://user@/x", null],
      ["mongodb+srv://cluster.example/x", null],
      ["http://localhost/x", null],
      ["", null],
    ];
    for (const [url, hosts] of cases) {
      assert.deepEqual(databaseHosts(url), hosts, url);
    }
  });
});

describe("isLocalDatabaseUrl", () => {
  test("every host must be localhost, 127.0.0.1 or [::1], on any port", () => {
    for (const url of [
      "mongodb://localhost/x",
      "mongodb://localhost:27018/adtell_dev?replicaSet=rs0&directConnection=true",
      "mongodb://127.0.0.1/x",
      "mongodb://127.0.0.1:27019/x",
      "mongodb://[::1]/x",
      "mongodb://[::1]:27018/x",
      `mongodb://admin:${SECRET}@localhost:27018/x`,
      "mongodb://localhost:27018,127.0.0.1:27019/x",
    ]) {
      assert.equal(isLocalDatabaseUrl(url), true, url);
    }
  });

  test("anything else is not local", () => {
    for (const url of [
      "mongodb+srv://cluster.example/x",
      "mongodb://db.example:27017/x",
      "mongodb://localhost:27018,db.example:27017/x",
      "mongodb://localhost?@evil.example/x",
      "mongodb://u:p@localhost#@evil.example/x",
      "mongodb://localhost,/x",
      "",
      "http://localhost/x",
      // the list is exact and case-sensitive: stricter than DNS, never looser
      "mongodb://LOCALHOST/x",
      "mongodb://127.0.0.2/x",
      "mongodb://localhost./x",
      "mongodb://mongo:27017/x",
      "mongodb://localhost/@evil.example/x",
      "mongodb://[::1]evil/x",
      "mongodb://localhost:abc/x",
      "mongodb://localhost:27017:1/x",
    ]) {
      assert.equal(isLocalDatabaseUrl(url), false, url);
    }
  });
});

describe("remoteHostsLabel", () => {
  test("names the non-local hosts without ports", () => {
    assert.equal(
      remoteHostsLabel(`mongodb://admin:${SECRET}@203.0.113.1:27017/x`),
      "host=203.0.113.1",
    );
    assert.equal(
      remoteHostsLabel("mongodb://localhost:27018,a.example:1,[2001:db8::1]:2/x"),
      "host=a.example,[2001:db8::1]",
    );
  });

  test("a URL without a plain host list says so", () => {
    for (const url of [
      `mongodb+srv://admin:${SECRET}@cluster.example/x`,
      "mongodb://localhost?@evil.example/x",
      "not a url",
    ]) {
      assert.equal(remoteHostsLabel(url), "not a plain mongodb:// URL", url);
    }
  });

  // An unescaped "/" or "," in a password moves part of it into the seed list
  test("never prints a piece of the credentials", () => {
    for (const url of [
      `mongodb://admin:pa/${SECRET}@203.0.113.1/x`,
      `mongodb://admin:${SECRET},b@203.0.113.1/x`,
      `mongodb://admin:a,${SECRET}@203.0.113.1/x`,
      `mongodb://admin:${SECRET}/x@203.0.113.1/x`,
      // a digit-only password after the user looks like a port
      "mongodb://admin:12345/x@203.0.113.1/db",
      `mongodb://admin:${SECRET}/x`,
    ]) {
      const label = remoteHostsLabel(url);
      assert.ok(!label.includes(SECRET), `${url} -> ${label}`);
      assert.ok(!label.includes("admin"), `${url} -> ${label}`);
    }
    assert.equal(remoteHostsLabel(`mongodb://admin:${SECRET}/x`), "host could not be read");
    assert.equal(
      remoteHostsLabel(`mongodb://admin:pa/${SECRET}@h/x`),
      "not a plain mongodb:// URL",
    );
  });
});

describe("checkDatabaseConfig", () => {
  const refused = (url: string, label: string) =>
    assert.throws(() => checkDatabaseConfig({ NODE_ENV: "development", DATABASE_URL: url }), {
      message: `${GUARD_MESSAGE} (got ${label})`,
    });

  test("outside production a non-local database stops the start", () => {
    refused(`mongodb+srv://user:${SECRET}@cluster.invalid/adtell`, "not a plain mongodb:// URL");
    refused(`mongodb://user:${SECRET}@db.example:27017/x`, "host=db.example");
    refused("mongodb://localhost:27018,db.example/x", "host=db.example");
    refused("mongodb://localhost?@evil.example/x", "not a plain mongodb:// URL");
    refused(`mongodb://user:${SECRET}/x`, "host could not be read");
    refused("mongodb://localhost/@evil.example/x", "not a plain mongodb:// URL");
    assert.throws(
      () => checkDatabaseConfig({ NODE_ENV: "test", DATABASE_URL: "mongodb://db.example/x" }),
      { message: `${GUARD_MESSAGE} (got host=db.example)` },
    );
  });

  test("outside production a local database is fine", () => {
    for (const NODE_ENV of ["development", "test"] as const) {
      checkDatabaseConfig({ NODE_ENV, DATABASE_URL: "mongodb://localhost:27018/adtell_dev" });
      checkDatabaseConfig({ NODE_ENV, DATABASE_URL: "mongodb://127.0.0.1/x" });
      checkDatabaseConfig({ NODE_ENV, DATABASE_URL: "mongodb://[::1]:27019/x" });
    }
  });

  test("production may use any database", () => {
    checkDatabaseConfig({
      NODE_ENV: "production",
      DATABASE_URL: "mongodb+srv://cluster.invalid/x",
    });
    checkDatabaseConfig({ NODE_ENV: "production", DATABASE_URL: "mongodb://db.example/x" });
    checkDatabaseConfig({ NODE_ENV: "production", DATABASE_URL: "mongodb://localhost/x" });
  });
});
