import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const SCRIPT = "scripts/seed-demo-ads.ts";
/** The backend root: the script path and `--import tsx` resolve from here wherever the run starts. */
const BACKEND_ROOT = join(import.meta.dirname, "..");

/** Runs the seed in its own process; resolves with the exit code and stderr instead of throwing. */
async function seed(env: Record<string, string>, args: string[] = []) {
  try {
    await run(process.execPath, ["--import", "tsx", SCRIPT, ...args], {
      cwd: BACKEND_ROOT,
      env: { PATH: process.env.PATH ?? "", ...env },
    });
    return { code: 0, stderr: "" };
  } catch (error: unknown) {
    // execFile rejects with the exit code and output attached to the error
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    const stderr = error instanceof Error && "stderr" in error ? error.stderr : undefined;
    return {
      code: typeof code === "number" ? code : -1,
      stderr: typeof stderr === "string" ? stderr : "",
    };
  }
}

// The local .env may hold the production URL: the seed must not write there by accident
test("the demo seed refuses a remote database without --yes (and never connects)", async () => {
  const res = await seed({
    DATABASE_URL: "mongodb+srv://user:pass@cluster.invalid/adtell",
    PUBLIC_AD_OWNER_EMAILS: "ads@example.com",
  });
  assert.equal(res.code, 1, res.stderr);
  assert.match(res.stderr, /not local; run again with --yes/);
});

test("the demo seed needs an operator email", async () => {
  const res = await seed({
    DATABASE_URL: "mongodb://localhost:27019/adtell_test",
    PUBLIC_AD_OWNER_EMAILS: "",
  });
  assert.equal(res.code, 1, res.stderr);
  assert.match(res.stderr, /PUBLIC_AD_OWNER_EMAILS is empty/);
});

test("the demo seed refuses a demo account that is also an operator", async () => {
  const res = await seed({
    DATABASE_URL: "mongodb://localhost:27019/adtell_test",
    PUBLIC_AD_OWNER_EMAILS: "ads@example.com,demo@example.com",
    DEMO_ACCOUNT_EMAIL: "demo@example.com",
  });
  assert.equal(res.code, 1, res.stderr);
  assert.match(res.stderr, /DEMO_ACCOUNT_EMAIL must not be listed/);
});
