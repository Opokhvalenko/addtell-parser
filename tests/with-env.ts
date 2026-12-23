import { strict as assert } from "node:assert";

/** Runs `fn` with `overrides` in process.env, then puts the previous values back. */
export function withEnv<T>(overrides: Record<string, string>, fn: () => T): T {
  const previous = Object.fromEntries(Object.keys(overrides).map((k) => [k, process.env[k]]));
  Object.assign(process.env, overrides);
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** The error `fn` throws; fails the test when it does not throw. */
export function errorOf(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof Error, "the thrown value is an Error");
    return error;
  }
  assert.fail("expected an error");
}
