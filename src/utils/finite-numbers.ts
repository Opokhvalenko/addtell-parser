/** The 400 text for a body or query number that is not finite; it never repeats the value. */
export const NON_FINITE_MESSAGE = "Numbers must be finite";

/**
 * Deeper than any body the API accepts; a deeper one is refused as a whole rather than walked
 * further or skipped.
 */
export const MAX_BODY_DEPTH = 32;

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * True when a parsed body holds a number that is not finite, or nests deeper than
 * `MAX_BODY_DEPTH`. Walks plain objects and arrays only: a Buffer or a stream of a multipart
 * body holds no JSON number.
 */
export function hasNonFiniteNumber(value: unknown, depth = 0): boolean {
  if (typeof value === "number") return !Number.isFinite(value);
  if (typeof value !== "object" || value === null) return false;
  if (depth >= MAX_BODY_DEPTH) return true;
  let children: unknown[] = [];
  if (Array.isArray(value)) {
    children = value;
  } else if (isPlainObject(value)) {
    children = Object.values(value);
  }
  return children.some((child) => hasNonFiniteNumber(child, depth + 1));
}
