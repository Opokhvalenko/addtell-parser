import { strict as assert } from "node:assert";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { TINYBIRD_TTL_DAYS } from "../src/config/analytics.js";
import { EnvSchema } from "../src/config/schema.js";
import { toRow } from "../src/modules/analytics/service.js";

const BACKEND_ROOT = join(import.meta.dirname, "..");
const TINYBIRD_DIR = join(BACKEND_ROOT, "tinybird");
const DATAFILE = join(TINYBIRD_DIR, "datasources", "analytics_events.datasource");
// One schema line: `name` Type `json:$.path`, (the last line has no comma)
const COLUMN_LINE = /^\s*`(?<name>\w+)`\s+(?<type>.+?)\s+`json:(?<path>\$\.[^`]+)`,?\s*$/;
const TTL_LINE = /^ENGINE_TTL "ts \+ toIntervalDay\((\d+)\)"$/m;
// Text columns with few distinct values: stored as LowCardinality(String), written as strings
const LOW_CARDINALITY_COLUMNS = new Set(["cur"]);
// Any TOKEN line, also indented; the matches are trimmed before comparing
const TOKEN_LINE = /^\s*TOKEN\b.*$/gm;
// Accepted spellings of the ignore entry for the CLI login file
const TINYB_ENTRIES = new Set([".tinyb", "/.tinyb", "**/.tinyb"]);

type Column = { name: string; type: string; path: string };

async function readDatafile(): Promise<string> {
  return readFile(DATAFILE, "utf8");
}

function columns(text: string): Column[] {
  const schema = text.split(/^SCHEMA >\s*$/m)[1]?.split(/^\s*$/m)[0] ?? "";
  return schema
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const { name, type, path } = COLUMN_LINE.exec(line)?.groups ?? {};
      assert.ok(name && type && path, `unreadable schema line: ${line}`);
      return { name, type, path };
    });
}

/** The ClickHouse type a stored row's value needs, from the value the API writes. */
function expectedType(name: string, value: unknown): string {
  if (value instanceof Date) return "DateTime";
  if (typeof value === "number") return "Float64";
  if (Array.isArray(value)) return "Array(String)";
  if (typeof value === "string") {
    return LOW_CARDINALITY_COLUMNS.has(name) ? "LowCardinality(String)" : "String";
  }
  throw new Error(`no ClickHouse type for ${name}`);
}

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

describe("Tinybird datasource file", () => {
  const row = toRow({ event: "pageLoad" });
  const values: ReadonlyMap<string, unknown> = new Map(Object.entries(row));

  test("has exactly the columns of a stored row, in the same order", async () => {
    const names = columns(await readDatafile()).map((c) => c.name);
    assert.deepEqual(names, Object.keys(row));
  });

  test("gives each column the type of the value the API writes", async () => {
    const cols = columns(await readDatafile());
    assert.ok(cols.length > 0);
    for (const { name, type } of cols) {
      assert.equal(type, expectedType(name, values.get(name)), name);
    }
  });

  test("reads each column from the field of the same name; the array with [:]", async () => {
    const cols = columns(await readDatafile());
    assert.ok(cols.length > 0);
    for (const { name, path } of cols) {
      const expected = Array.isArray(values.get(name)) ? `$.${name}[:]` : `$.${name}`;
      assert.equal(path, expected, name);
    }
  });

  test("keeps rows as long as the Mongo store does by default", async () => {
    const match = TTL_LINE.exec(await readDatafile());
    assert.ok(match, "ENGINE_TTL line missing");
    assert.equal(Number(match[1]), EnvSchema.properties.ANALYTICS_RETENTION_DAYS.default);
    // The start-up storage check counts on the same days
    assert.equal(Number(match[1]), TINYBIRD_TTL_DAYS);
  });

  test("the Tinybird project creates one append token and one read token, nothing else", async () => {
    const files = await filesUnder(TINYBIRD_DIR);
    const texts = await Promise.all(files.map((file) => readFile(file, "utf8")));
    const tokens = texts.flatMap((text) => (text.match(TOKEN_LINE) ?? []).map((t) => t.trim()));
    assert.deepEqual(tokens.sort(), [
      "TOKEN adtell_api_append APPEND",
      "TOKEN adtell_api_read READ",
    ]);
  });

  test("the CLI login file (admin token) is kept out of git and the Docker image", async () => {
    for (const ignoreFile of [".gitignore", ".dockerignore"]) {
      const text = await readFile(join(BACKEND_ROOT, ignoreFile), "utf8");
      const lines = text.split(/\r?\n/).map((line) => line.trim());
      assert.ok(
        lines.some((line) => TINYB_ENTRIES.has(line)),
        `${ignoreFile}: no .tinyb entry`,
      );
      assert.ok(!lines.some((line) => line.startsWith("!") && line.includes(".tinyb")), ignoreFile);
    }
  });
});
