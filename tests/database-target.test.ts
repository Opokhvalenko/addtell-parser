import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, test } from "node:test";

const CHILD = path.resolve(import.meta.dirname, "fixtures/database-target-child.ts");
const BACKEND_ROOT = path.resolve(import.meta.dirname, "..");
// Far above tsx startup on a loaded runner; the guard itself never connects
const SPAWN_TIMEOUT_MS = 60_000;
const SECRET = "s3cr3t-pass";
const NOT_LOCAL = /^probe: the database is not local; run again with --yes to write to it/;

/** Runs the write scripts' guard in its own process with only `DATABASE_URL` and `PATH` set. */
function guard(databaseUrl: string, args: string[] = []) {
  const res = spawnSync(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), CHILD, ...args],
    {
      cwd: BACKEND_ROOT,
      env: { PATH: process.env.PATH ?? "", DATABASE_URL: databaseUrl },
      encoding: "utf8",
      timeout: SPAWN_TIMEOUT_MS,
    },
  );
  const failure = res.error ? ` (${res.error.message})` : "";
  return {
    code: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    why: `status=${res.status} signal=${res.signal}${failure}\n${res.stdout}\n${res.stderr}`,
  };
}

describe("write scripts: database guard", () => {
  test("a local database passes without --yes", () => {
    for (const url of [
      "mongodb://localhost:27018/adtell_dev?replicaSet=rs0&directConnection=true",
      "mongodb://127.0.0.1/adtell_dev",
      "mongodb://[::1]:27018,localhost:27019/adtell_dev",
    ]) {
      const res = guard(url);
      assert.equal(res.code, 0, `${url}: ${res.stderr}`);
      assert.equal(res.stdout, "guard passed\n");
    }
  });

  // The Mongo driver connects to the host after the last "@": WHATWG URL reads `localhost` here
  test("an authority with ?, # or / before @ is not local", () => {
    for (const url of [
      "mongodb://localhost?@evil.example/x",
      "mongodb://u:p@localhost#@evil.example/x",
      "mongodb://localhost/@evil.example/x",
    ]) {
      const res = guard(url);
      assert.equal(res.code, 1, `${url}: ${res.stdout}`);
      assert.match(res.stderr, NOT_LOCAL);
      assert.doesNotMatch(res.stdout, /guard passed/);
    }
  });

  test("a seed list with one remote host is not local and names that host", () => {
    const res = guard("mongodb://localhost:27018,evil.example:27017/x");
    assert.equal(res.code, 1);
    assert.match(res.stderr, NOT_LOCAL);
    assert.match(res.stderr, /\(got host=evil\.example\)\n$/);
  });

  test("the message never prints the credentials", () => {
    for (const url of [
      `mongodb://admin:${SECRET}@203.0.113.1:27017/x`,
      `mongodb://admin:pa/${SECRET}@203.0.113.1/x`,
      `mongodb://admin:a,${SECRET}@203.0.113.1/x`,
      "mongodb://admin:12345/x@203.0.113.1/db",
      `mongodb+srv://admin:${SECRET}@cluster.invalid/x`,
    ]) {
      const res = guard(url);
      assert.equal(res.code, 1, url);
      assert.match(res.stderr, NOT_LOCAL);
      assert.ok(!res.stderr.includes(SECRET), res.stderr);
      assert.ok(!res.stderr.includes("admin"), res.stderr);
    }
  });

  // Production one-offs: Atlas is a mongodb+srv URL and must still be writable on purpose
  test("--yes lets a remote or unreadable URL through", () => {
    for (const url of [
      "mongodb+srv://user:pass@cluster.invalid/adtell",
      "mongodb://203.0.113.1:27017/x",
      "mongodb://localhost?@evil.example/x",
    ]) {
      const res = guard(url, ["--yes"]);
      assert.equal(res.code, 0, `${url}: ${res.stderr}`);
      assert.equal(res.stdout, "guard passed\n");
    }
  });

  test("an empty URL is refused even with --yes", () => {
    const res = guard("", ["--yes"]);
    assert.equal(res.code, 1);
    assert.equal(res.stderr, "probe: DATABASE_URL is not set\n");
  });
});
