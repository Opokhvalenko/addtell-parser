export type NormalizedError = {
  message: string;
  name?: string;
};

export function normalizeError(e: unknown): NormalizedError {
  if (e && typeof e === "object") {
    const maybeMsg = (e as { message?: unknown }).message;
    const maybeName = (e as { name?: unknown }).name;

    const out: NormalizedError = { message: String(maybeMsg ?? e) };
    if (typeof maybeName === "string") out.name = maybeName;
    return out;
  }
  return { message: String(e) };
}

/** Prisma's unique-constraint violation (a parallel write took the same unique value). */
export function isUniqueViolation(e: unknown): boolean {
  // By shape, not `instanceof`: the runtime class can be loaded twice (ESM and CJS copies)
  return !!e && typeof e === "object" && "code" in e && e.code === "P2002";
}
