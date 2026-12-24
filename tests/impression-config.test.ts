import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { EnvSchema } from "../src/config/schema.js";
import { closeTestApp, createTestAppWithEnv } from "./setup.js";

// Its own file: each case boots an app, and `config.test.ts` is close to the 20 s file timeout
describe("impression bounds (ABE-R37)", () => {
  const { properties } = EnvSchema;

  test("defaults: 600 capped impressions a minute, at most 200 000 stored", () => {
    assert.equal(properties.IMPRESSION_GLOBAL_PER_MINUTE.default, 600);
    assert.equal(properties.IMPRESSION_MAX_STORED.default, 200000);
  });

  for (const [name, value] of [
    ["IMPRESSION_GLOBAL_PER_MINUTE", "0"],
    ["IMPRESSION_GLOBAL_PER_MINUTE", "100001"],
    ["IMPRESSION_MAX_STORED", "0"],
    ["IMPRESSION_MAX_STORED", "300001"],
  ] as const) {
    test(`${name}=${value} stops the start`, async () => {
      await assert.rejects(createTestAppWithEnv({ [name]: value }), new RegExp(name));
    });
  }

  test("the highest allowed values start", async () => {
    const app = await createTestAppWithEnv({
      IMPRESSION_GLOBAL_PER_MINUTE: "100000",
      IMPRESSION_MAX_STORED: "300000",
    });
    await closeTestApp(app);
  });
});
