/**
 * A small in-memory cache of loads by key: the analytics reads (each Tinybird read counts
 * against a daily limit), the health check (a public route, one database ping per cache
 * time) and parsed articles (a parse takes seconds of CPU). Per process, emptied by a restart.
 */

/** Longest time callers share one load in flight; after it a hung load no longer blocks the key. */
export const MAX_IN_FLIGHT_MS = 30_000;

export type LoadCacheOptions<V> = {
  /** How long a successful load is reused. 0 = only callers of a load in flight share it. */
  ttlMs: number;
  /** How long a failed load is reused, so an outage does not cost a read per request. 0 = not kept. */
  failureTtlMs: number;
  /** The oldest key goes first once there are more. */
  maxKeys: number;
  /** Failures that cost nothing to retry (a refused read) are not kept. Default: all are kept. */
  keepFailure?: (err: unknown) => boolean;
  /** Values it refuses still reach the callers of their load, then are not kept. Default: all kept. */
  keepValue?: (value: V) => boolean;
  maxInFlightMs?: number;
  now?: () => number;
};

export type LoadCache<V> = {
  get(key: string, load: () => Promise<V>): Promise<V>;
  size(): number;
};

type Entry<V> = { value: Promise<V>; pending: boolean; startedAt: number; expiresAt: number };

export function createLoadCache<V>(opts: LoadCacheOptions<V>): LoadCache<V> {
  const now = opts.now ?? Date.now;
  const maxInFlightMs = opts.maxInFlightMs ?? MAX_IN_FLIGHT_MS;
  const keepFailure = opts.keepFailure ?? (() => true);
  const keepValue = opts.keepValue ?? (() => true);
  const entries = new Map<string, Entry<V>>();

  const store = (key: string, entry: Entry<V>) => {
    // Re-inserting moves the key to the end, so the first key is always the oldest
    entries.delete(key);
    entries.set(key, entry);
    while (entries.size > opts.maxKeys) {
      const oldest = entries.keys().next();
      if (oldest.done) break;
      entries.delete(oldest.value);
    }
  };

  const isFresh = (entry: Entry<V>, at: number) =>
    entry.pending ? at < entry.startedAt + maxInFlightMs : at < entry.expiresAt;

  return {
    get(key, load) {
      const at = now();
      const hit = entries.get(key);
      if (hit && isFresh(hit, at)) return hit.value;

      const value = load();
      const entry: Entry<V> = { value, pending: true, startedAt: at, expiresAt: at };
      store(key, entry);
      // The cache time starts when the load settles, not when it started
      value.then(
        (settled) => {
          entry.pending = false;
          if (keepValue(settled)) {
            entry.expiresAt = now() + opts.ttlMs;
          } else if (entries.get(key) === entry) {
            entries.delete(key);
          }
        },
        (err: unknown) => {
          entry.pending = false;
          if (entries.get(key) !== entry) return;
          if (opts.failureTtlMs > 0 && keepFailure(err)) {
            entry.expiresAt = now() + opts.failureTtlMs;
          } else {
            entries.delete(key);
          }
        },
      );
      return value;
    },
    size: () => entries.size,
  };
}
