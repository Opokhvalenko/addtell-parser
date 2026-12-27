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

export const BAD_REQUEST = 400;
export const CONFLICT = 409;
export const SERVER_ERROR = 500;
const LAST_STATUS = 599;

/**
 * The status the error handler answers with for a thrown value. Shared with the tracing hook,
 * so a span is marked failed exactly when the client gets a 5xx. Plugins also throw plain
 * objects (the rate limiter throws `{ statusCode: 429, … }`); anything else, and any status
 * Fastify cannot send, is a 500.
 */
export function responseStatusOf(e: unknown): number {
  if (isUniqueViolation(e)) return CONFLICT;
  if (!e || typeof e !== "object") return SERVER_ERROR;
  if ("validation" in e && e.validation) return BAD_REQUEST;
  const statusCode = "statusCode" in e ? e.statusCode : undefined;
  if (typeof statusCode !== "number" || !Number.isInteger(statusCode)) return SERVER_ERROR;
  return statusCode >= BAD_REQUEST && statusCode <= LAST_STATUS ? statusCode : SERVER_ERROR;
}
