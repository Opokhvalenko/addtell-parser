import { strict as assert } from "node:assert";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

/**
 * `tsc` never deletes: a file compiled once stays in `dist/` after its source is gone, and
 * `@fastify/autoload` registers every `dist/plugins/*.plugin.js` at start. So the build starts
 * from an empty `dist/`.
 */
const pkg: { scripts?: Record<string, string | undefined> } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
assert.ok(pkg.scripts, "package.json has scripts");
const { scripts } = pkg;

describe("the build starts from an empty dist", () => {
  let root = "";
  before(() => {
    root = mkdtempSync(join(tmpdir(), "adtell-clean-"));
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  /** Runs the project's own `clean` command in `cwd`. */
  const clean = (cwd: string) => {
    assert.ok(scripts.clean, "package.json has a clean script");
    execSync(scripts.clean, { cwd, stdio: "pipe" });
  };

  test("npm runs clean before every build", () => {
    assert.equal(scripts.prebuild, "npm run clean");
    // `rebuild` (clean + build) is redundant now that prebuild cleans: it would clean twice
    assert.equal(scripts.rebuild, undefined);
  });

  test("clean removes files whose source is gone", () => {
    const dir = join(root, "stale");
    mkdirSync(join(dir, "dist", "plugins"), { recursive: true });
    mkdirSync(join(dir, "dist", "old"), { recursive: true });
    writeFileSync(join(dir, "dist", "plugins", "zz-stale.plugin.js"), "export default () => {};");
    writeFileSync(join(dir, "dist", "old", "x.js"), "");
    writeFileSync(join(dir, "keep.txt"), "");

    clean(dir);

    assert.ok(!existsSync(join(dir, "dist")));
    // Only dist goes
    assert.ok(existsSync(join(dir, "keep.txt")));
  });

  test("clean succeeds when there is no dist (a fresh checkout, the Docker build)", () => {
    const dir = join(root, "fresh");
    mkdirSync(dir);
    clean(dir);
    clean(dir);
    assert.ok(!existsSync(join(dir, "dist")));
  });
});
