import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { hasLoneSurrogate } from "../src/utils/unicode.js";

const HIGH = "\uD800";
const LOW = "\uDC00";
const PAIR = "😀";

describe("hasLoneSurrogate", () => {
  const cases: Array<[string, string, boolean]> = [
    ["empty", "", false],
    ["plain", "Sale", false],
    ["a pair", `a${PAIR}b`, false],
    ["two pairs in a row", `${PAIR}${PAIR}`, false],
    ["high alone", `a${HIGH}b`, true],
    ["low alone", `a${LOW}b`, true],
    ["high at the end", `a${HIGH}`, true],
    ["low at the start", `${LOW}a`, true],
    ["a pair, then a lone low", `${PAIR}${LOW}`, true],
    ["a lone high, then a pair", `${HIGH}${PAIR}`, true],
    ["low before high (reversed pair)", `${LOW}${HIGH}`, true],
  ];
  for (const [name, value, expected] of cases) {
    test(name, () => {
      assert.equal(hasLoneSurrogate(value), expected);
    });
  }

  test("the same answer on a second call (no state kept between calls)", () => {
    const value = `xx${LOW}`;
    assert.equal(hasLoneSurrogate(value), true);
    assert.equal(hasLoneSurrogate(value), true);
    assert.equal(hasLoneSurrogate("ok"), false);
  });
});
