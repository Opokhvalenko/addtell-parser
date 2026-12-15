import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { createWriteHealth, WRITE_FAILURE_HOLD_MS } from "../src/modules/analytics/write-health.js";

function setup() {
  let now = 1_000_000;
  const health = createWriteHealth(() => now);
  return {
    health,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("createWriteHealth", () => {
  test("no write yet is ok", () => {
    assert.equal(setup().health.ok(), true);
  });

  test("a failure is not ok, the next success is ok again", () => {
    const { health } = setup();
    health.record(false);
    assert.equal(health.ok(), false);
    health.record(true);
    assert.equal(health.ok(), true);
  });

  test("a failure stops counting after the hold time", () => {
    const { health, advance } = setup();
    health.record(false);
    advance(WRITE_FAILURE_HOLD_MS - 1);
    assert.equal(health.ok(), false);
    advance(1);
    assert.equal(health.ok(), true);
  });

  test("a new failure starts the hold time again", () => {
    const { health, advance } = setup();
    health.record(false);
    advance(WRITE_FAILURE_HOLD_MS - 1);
    health.record(false);
    advance(1);
    assert.equal(health.ok(), false);
  });
});
