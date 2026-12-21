import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { FS_AREA_STATIC, FS_PROBES, fsAreaOf, isFsProbe } from "../src/telemetry/fs-filter.js";

const ROOT = join("/srv", "app", "public");
const CWD = join("/srv", "app");
const area = (...args: unknown[]) => fsAreaOf(args, ROOT, CWD);

describe("fsAreaOf (B9: which fs calls may become a span)", () => {
  const cases: Array<[string, unknown, string | null]> = [
    ["absolute file inside public/", join(ROOT, "assets", "a.css"), FS_AREA_STATIC],
    ["relative file inside public/", join("public", "assets", "a.css"), FS_AREA_STATIC],
    ["the public/ root itself", ROOT, FS_AREA_STATIC],
    ["sibling folder with the same prefix", join(CWD, "public-x", "a.css"), null],
    ["`..` out of public/", join(ROOT, "..", "src", "index.ts"), null],
    ["outside the app", join("/etc", "passwd"), null],
    ["node_modules under public/", join(ROOT, "node_modules", "x", "a.css"), null],
    ["node_modules elsewhere", join(CWD, "node_modules", "x", "public", "a.css"), null],
    ["file named like node_modules", join(ROOT, "node_modules.css"), FS_AREA_STATIC],
    ["folder ending in node_modules", join(ROOT, "x_node_modules", "a.css"), FS_AREA_STATIC],
    ["leaves and re-enters public/", join(ROOT, "..", "public", "a.css"), FS_AREA_STATIC],
    ["relative path out and back in", "public/../public/a.css", FS_AREA_STATIC],
    ["trailing slash on the root", `${ROOT}/`, FS_AREA_STATIC],
    ["double and dot segments", `${ROOT}//assets/./a.css`, FS_AREA_STATIC],
    ["Buffer with NUL", Buffer.from(`${join(ROOT, "a.css")}\0`), null],
    ["Uint8Array inside public/", new TextEncoder().encode(join(ROOT, "a.css")), FS_AREA_STATIC],
    ["file: URL with %00", new URL("file:///srv/app/public/a%00.css"), null],
    ["file: URL with %2f", new URL("file:///srv/app/public%2fa.css"), null],
    ["null", null, null],
    ["array", [join(ROOT, "a.css")], null],
    ["Buffer inside public/", Buffer.from(join(ROOT, "a.css")), FS_AREA_STATIC],
    ["Buffer outside", Buffer.from(join(CWD, "src", "a.ts")), null],
    ["file: URL inside public/", pathToFileURL(join(ROOT, "a.css")), FS_AREA_STATIC],
    ["file: URL outside", pathToFileURL(join(CWD, "src", "a.ts")), null],
    ["file: URL with a host", new URL("file://host/srv/app/public/a.css"), null],
    ["http URL", new URL("http://example.test/public/a.css"), null],
    ["file descriptor", 1, null],
    ["undefined", undefined, null],
    ["empty string", "", null],
    ["string with NUL", `${join(ROOT, "a.css")}\0`, null],
    ["object", { path: join(ROOT, "a.css") }, null],
  ];
  for (const [name, arg, expected] of cases) {
    test(name, () => assert.equal(area(arg, "utf8"), expected));
  }

  test("no arguments → null", () => assert.equal(area(), null));

  test("empty string is not a path even when cwd is inside public/", () => {
    assert.equal(fsAreaOf([""], ROOT, ROOT), null);
    assert.equal(fsAreaOf(["a.css"], ROOT, ROOT), FS_AREA_STATIC);
  });

  test("never throws: a throwing arguments getter or URL property gives null", () => {
    const args = {
      length: 1,
      get 0(): unknown {
        throw new Error("boom");
      },
    };
    const url = new URL("file:///srv/app/public/a.css");
    Object.defineProperty(url, "protocol", {
      get() {
        throw new Error("boom");
      },
    });
    assert.equal(fsAreaOf(args, ROOT, CWD), null);
    assert.equal(area(url), null);
  });

  test("a deploy folder named node_modules does not hide public/", () => {
    const root = join("/opt", "node_modules", "app", "public");
    assert.equal(fsAreaOf([join(root, "a.css")], root, root), FS_AREA_STATIC);
    assert.equal(fsAreaOf([join(root, "node_modules", "a.css")], root, root), null);
  });

  test("defaults to <cwd>/public", () => {
    assert.equal(fsAreaOf([join(process.cwd(), "public", "a.css")]), FS_AREA_STATIC);
    assert.equal(fsAreaOf([join(process.cwd(), "src", "index.ts")]), null);
  });
});

describe("isFsProbe (existence checks never become a span)", () => {
  // Names exactly as instrumentation-fs reports them (dist/constants.mjs, SYNC_FUNCTIONS)
  const sync: Record<string, string> = {
    access: "accessSync",
    exists: "existsSync",
    lstat: "lstatSync",
    opendir: "opendirSync",
    readdir: "readdirSync",
    realpath: "realpathSync",
    "realpath.native": "realpathSync.native",
    stat: "statSync",
  };
  for (const name of FS_PROBES) {
    test(`${name} and ${sync[name]} are probes`, () => {
      assert.equal(isFsProbe(name), true);
      assert.equal(isFsProbe(sync[name] ?? ""), true);
    });
  }
  test("every probe name exists in the library (instrumentation-fs dist/constants.mjs)", () => {
    // Not in the package exports, so read as text: a renamed function must fail here
    const entry = createRequire(import.meta.url).resolve("@opentelemetry/instrumentation-fs");
    const constants = readFileSync(join(dirname(entry), "constants.mjs"), "utf8");
    for (const name of Object.entries(sync).flat()) {
      assert.ok(constants.includes(`"${name}"`), `${name} not in the library`);
    }
  });
  test("the probe list is the agreed one", () => {
    assert.deepEqual([...FS_PROBES].sort(), [
      "access",
      "exists",
      "lstat",
      "opendir",
      "readdir",
      "realpath",
      "realpath.native",
      "stat",
    ]);
  });
  for (const name of [
    "open",
    "readFile",
    "openSync",
    "readFileSync",
    "writeFile",
    "realpath.nativeSync",
    "statx",
    "Stat",
    "",
  ]) {
    test(`${name || "(empty)"} is not a probe`, () => assert.equal(isFsProbe(name), false));
  }
});
