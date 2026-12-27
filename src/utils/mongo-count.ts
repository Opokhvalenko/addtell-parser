import type { RawCommandClient } from "./mongo-ttl.js";

/**
 * The `n` of a `count` command answer. The driver gives extended JSON, so a 64-bit count may come
 * as `{ $numberLong: "…" }`. Anything that is not a whole number ≥ 0 is an error, never a count.
 */
export function parseCountResult(res: unknown): number {
  const n = prop(res, "n");
  const wrapped = prop(n, "$numberLong") ?? prop(n, "$numberInt");
  const value = typeof wrapped === "string" && DIGITS.test(wrapped) ? Number(wrapped) : n;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  throw new Error("unexpected answer to the count command");
}

const DIGITS = /^\d+$/;

/** `value[key]` when `value` is an object (a raw command answer is untyped JSON). */
export function prop(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/** Documents in `collection`: `count` without a query reads the collection metadata, no scan. */
export async function countCollection(
  client: RawCommandClient,
  collection: string,
): Promise<number> {
  return parseCountResult(await client.$runCommandRaw({ count: collection }));
}
