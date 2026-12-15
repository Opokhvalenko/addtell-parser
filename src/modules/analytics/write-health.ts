/**
 * Whether analytics writes are working, from the writes themselves: `/health` must not call
 * Tinybird (every call counts against the daily request limit, and the route is public).
 */

/** A quiet site writes nothing: a failure older than this no longer marks the store down. */
export const WRITE_FAILURE_HOLD_MS = 15 * 60_000;

export interface WriteHealth {
  /** Called after each insert. */
  record(ok: boolean): void;
  /** No write yet = ok; a failure = not ok until the next success or `WRITE_FAILURE_HOLD_MS`. */
  ok(): boolean;
}

export function createWriteHealth(now: () => number = Date.now): WriteHealth {
  let failedAt: number | undefined;
  return {
    record(ok) {
      failedAt = ok ? undefined : now();
    },
    ok() {
      return failedAt === undefined || now() - failedAt >= WRITE_FAILURE_HOLD_MS;
    },
  };
}
