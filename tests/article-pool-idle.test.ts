import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { test } from "node:test";

// On its own file: if an idle worker held its process, every pool in this test process would
// hang too, and the file timeout would hide the failing check.

const BACKEND_ROOT = join(import.meta.dirname, "..");
/** The idle child exits in about a second; a worker holding it would run until this kill. */
const CHILD_DEADLINE_MS = 9000;

/** Runs the idle child with `args`; its exit code (null once killed) and output. */
async function runChild(
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--import",
      "./tests/test-env.mjs",
      "tests/fixtures/article-pool-idle-child.ts",
      ...args,
    ],
    { cwd: BACKEND_ROOT, env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), CHILD_DEADLINE_MS);
  const [code] = (await once(child, "close")) as [number | null];
  clearTimeout(timer);
  return { code, stdout, stderr };
}

test("an idle article worker does not keep the process alive", async () => {
  const { code, stdout, stderr } = await runChild([]);
  assert.equal(code, 0, `killed or failed: ${stderr}`);
  assert.match(stdout, /parsed=true/);
});

test("a worker started ahead of any parse does not keep the process alive", async () => {
  const { code, stdout, stderr } = await runChild(["warm"]);
  assert.equal(code, 0, `killed or failed: ${stderr}`);
  assert.match(stdout, /warmed/);
});
