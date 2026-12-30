import { withTimeout } from "./with-timeout.js";

/** Why a write budget refused a row. */
export type BudgetSkipReason = "rate" | "stored_cap" | "client_share";

const MINUTE_MS = 60_000;
/** How often the stored-row count is read again. */
export const STORED_COUNT_REFRESH_MS = 60_000;
/** A count that takes longer fails: a stalled query must not hold requests or stop refreshes. */
export const STORED_COUNT_TIMEOUT_MS = 5_000;

export type WriteBudget = {
  /**
   * How many of `n` rows may be stored now; the rest are dropped for `reason`. `client` (an
   * address) counts against its own share when the budget has `clientsPerMinute`.
   */
  take(
    n: number,
    client?: string,
  ): Promise<{ accepted: number; dropped: number; reason?: BudgetSkipReason }>;
};

/**
 * A write budget across all clients (analytics events, frequency counters). Two bounds, either one
 * is enough to stop a flood:
 * - `perMinute` rows in a fixed one-minute window (in memory: bounds bursts);
 * - `maxStored` rows in the store, read from the store itself, so it also holds after a restart.
 *   The first call waits for the first count; later calls use the last one (plus what was
 *   accepted since) and refresh it in the background at most every `refreshMs`. Until a count
 *   is known, or when it failed or took over `countTimeoutMs`, nothing is stored: the bound is
 *   never assumed to be fine. A count does not see rows still in a caller's write buffer, so
 *   the store can pass the cap by at most that buffer (analytics: `MAX_BUFFERED_EVENTS`).
 * With `clientsPerMinute` one client gets at most that part of the minute (2 = a half, at least
 * one row), so a single address cannot use it up. Only accepted rows are counted, so the counts
 * per client are never more than `perMinute`.
 */
export function createWriteBudget(opts: {
  perMinute: number;
  maxStored: number;
  clientsPerMinute?: number;
  countStored?: (() => Promise<number>) | undefined;
  onCountError?: (err: unknown) => void;
  refreshMs?: number;
  countTimeoutMs?: number;
  now?: () => number;
}): WriteBudget {
  const now = opts.now ?? Date.now;
  const refreshMs = opts.refreshMs ?? STORED_COUNT_REFRESH_MS;
  const countTimeoutMs = opts.countTimeoutMs ?? STORED_COUNT_TIMEOUT_MS;
  const countStored = opts.countStored;
  let windowStart = Number.NEGATIVE_INFINITY;
  let usedInWindow = 0;
  const perClient = Math.max(1, Math.floor(opts.perMinute / (opts.clientsPerMinute ?? 1)));
  const usedByClient = new Map<string, number>();
  /** Rows in the store as last counted, plus those accepted since; null = unknown or failed. */
  let stored: number | null = null;
  let countedAt = Number.NEGATIVE_INFINITY;
  let counting: Promise<void> | null = null;
  /** The first count: every call waits for it, also those that arrive while it runs. */
  let firstCount: Promise<void> | null = null;

  function refresh(counter: () => Promise<number>): Promise<void> {
    if (!counting) {
      countedAt = now();
      // Through a promise, so a count that throws at once is a failed count too
      counting = withTimeout(Promise.resolve().then(counter), countTimeoutMs)
        .then(
          (n) => {
            stored = n;
          },
          (err: unknown) => {
            stored = null;
            opts.onCountError?.(err);
          },
        )
        .finally(() => {
          counting = null;
        });
    }
    return counting;
  }

  return {
    async take(n, client) {
      let capRoom = Number.POSITIVE_INFINITY;
      if (countStored) {
        firstCount ??= refresh(countStored);
        await firstCount;
        if (now() - countedAt >= refreshMs) void refresh(countStored);
        capRoom = stored === null ? 0 : Math.max(0, opts.maxStored - stored);
      }

      const t = now();
      if (t - windowStart >= MINUTE_MS) {
        windowStart = t;
        usedInWindow = 0;
        usedByClient.clear();
      }
      const rateRoom = Math.max(0, opts.perMinute - usedInWindow);

      const usedByThis = client === undefined ? 0 : (usedByClient.get(client) ?? 0);
      const clientRoom = client === undefined ? rateRoom : Math.max(0, perClient - usedByThis);

      const accepted = Math.min(n, rateRoom, capRoom, clientRoom);
      usedInWindow += accepted;
      if (client !== undefined && accepted > 0) usedByClient.set(client, usedByThis + accepted);
      if (stored !== null) stored += accepted;
      const dropped = n - accepted;
      if (dropped === 0) return { accepted, dropped };
      if (clientRoom < Math.min(rateRoom, capRoom)) {
        return { accepted, dropped, reason: "client_share" };
      }
      return { accepted, dropped, reason: capRoom < rateRoom ? "stored_cap" : "rate" };
    },
  };
}
