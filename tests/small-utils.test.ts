import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { escapeHtml } from "../src/utils/escape-html.js";
import { withTimeout } from "../src/utils/with-timeout.js";

const BOUND_MS = 1_000;

describe("escapeHtml", () => {
  test("escapes the five HTML-significant characters", () => {
    assert.equal(
      escapeHtml(`<a href="x">Tom & Jerry's</a>`),
      "&lt;a href=&quot;x&quot;&gt;Tom &amp; Jerry&#39;s&lt;/a&gt;",
    );
  });

  test("escapes an existing entity once more, as text", () => {
    assert.equal(escapeHtml("&amp;"), "&amp;amp;");
  });

  test("leaves plain and unicode text as it is", () => {
    assert.equal(escapeHtml("Кава — 89 EUR ☕"), "Кава — 89 EUR ☕");
  });
});

describe("withTimeout", () => {
  test("passes a value through and clears its timer", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const clear = t.mock.method(globalThis, "clearTimeout");
    assert.equal(await withTimeout(Promise.resolve(7), BOUND_MS), 7);
    assert.equal(clear.mock.callCount(), 1);
  });

  test("passes a rejection through and clears its timer", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const clear = t.mock.method(globalThis, "clearTimeout");
    await assert.rejects(withTimeout(Promise.reject(new Error("boom")), BOUND_MS), /boom/);
    assert.equal(clear.mock.callCount(), 1);
  });

  test("rejects at the bound when the promise never settles", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pending = withTimeout(new Promise<never>(() => {}), BOUND_MS);
    t.mock.timers.tick(BOUND_MS);
    await assert.rejects(pending, new RegExp(`timed out after ${BOUND_MS} ms`));
  });
});
