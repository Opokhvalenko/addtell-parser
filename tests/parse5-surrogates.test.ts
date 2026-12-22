import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { load } from "cheerio";
import { sanitizeCreativeHtml } from "../src/modules/adserver/creative.js";

/** First parse5 release without GHSA-wp8c-jm64-5g84 (two low surrogates throw a RangeError). */
const MIN_PARSE5_VERSION = [8, 1, 1] as const;
/** Every installed copy, nested ones included: `node_modules/parse5`, `node_modules/x/node_modules/parse5`. */
const PARSE5_ENTRY = /(?:^|\/)node_modules\/parse5$/;
const TWO_LOW_SURROGATES = "\uDC00\uDC00";

type LockEntry = { version?: string };

function isAtLeast(version: string, minimum: readonly number[]): boolean {
  const parts = version.split(".").map((part) => Number.parseInt(part, 10));
  for (const [index, wanted] of minimum.entries()) {
    const have = parts[index] ?? 0;
    if (have !== wanted) return have > wanted;
  }
  return true;
}

function parse5Versions(): Array<[string, string]> {
  const lockUrl = new URL("../package-lock.json", import.meta.url);
  const lock = JSON.parse(readFileSync(lockUrl, "utf8")) as { packages: Record<string, LockEntry> };
  return Object.entries(lock.packages)
    .filter(([path]) => PARSE5_ENTRY.test(path))
    .map(([path, entry]) => [path, entry.version ?? ""]);
}

describe("parse5 and lone surrogates", () => {
  test("isAtLeast compares versions part by part as numbers", () => {
    assert.equal(isAtLeast("8.1.1", MIN_PARSE5_VERSION), true);
    assert.equal(isAtLeast("8.10.0", MIN_PARSE5_VERSION), true);
    assert.equal(isAtLeast("9.0.0", MIN_PARSE5_VERSION), true);
    assert.equal(isAtLeast("8.1.0", MIN_PARSE5_VERSION), false);
    assert.equal(isAtLeast("8.0.1", MIN_PARSE5_VERSION), false);
    assert.equal(isAtLeast("7.3.0", MIN_PARSE5_VERSION), false);
  });

  test("every parse5 copy in the lockfile is a fixed release", () => {
    const versions = parse5Versions();
    assert.ok(versions.length > 0, "no parse5 entry found in package-lock.json");
    const old = versions.filter(([, version]) => !isAtLeast(version, MIN_PARSE5_VERSION));
    assert.deepEqual(old, []);
  });

  test("cheerio parses two low surrogates without throwing", () => {
    const $ = load(`<p>a${TWO_LOW_SURROGATES}b</p>`);
    assert.match($("p").text(), /^a.*b$/s);
  });

  test("the creative sanitizer keeps the text around two low surrogates", () => {
    assert.match(sanitizeCreativeHtml(`<b>x${TWO_LOW_SURROGATES}</b>`), /x/);
  });
});
