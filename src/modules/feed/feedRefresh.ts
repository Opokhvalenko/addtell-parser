import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import { normalizeError } from "../../utils/errors.js";
import { parseFeed } from "./feedParser.js";
import { type FeedParser, syncFeed } from "./feedService.js";
import { allowedFeedUrls } from "./sources.js";

const MS_PER_MINUTE = 60_000;
/** On shutdown, how long to wait for a running refresh before Prisma disconnects anyway. */
export const SHUTDOWN_WAIT_MS = 5_000;

export type FeedRefreshResult = { url: string; ok: boolean };

export type FeedRefresher = {
  /** Refreshes every configured feed, one after another. A call during a run joins that run. */
  refreshAll(): Promise<FeedRefreshResult[]>;
  /**
   * Fetches and stores one feed; a call while the same URL is syncing (a parallel first read,
   * the boot-time run) joins that sync. Rejects when the source fails.
   */
  syncOnce(url: string): Promise<void>;
  /** True while `syncOnce(url)` is fetching or writing this feed. */
  isSyncing(url: string): boolean;
  /**
   * Starts `refreshAll` in the background when the feed is older than `FEEDS_STALE_MINUTES` and
   * no refresh started within that time (a failing source is not retried on every request).
   * Returns at once; true when a refresh was started.
   */
  refreshIfStale(updatedAt: Date): boolean;
  /** Resolves when no refresh is running, or after `maxWaitMs` (a hung source must not block shutdown). */
  idle(maxWaitMs?: number): Promise<void>;
};

type RefresherDeps = { parse?: FeedParser; now?: () => number };

/**
 * The free Render instance sleeps after ~15 minutes idle, and a sleeping instance runs no cron.
 * So the cron job and the first read after waking both refresh, through this one object, which
 * makes sure only one refresh runs at a time.
 */
export function createFeedRefresher(
  app: FastifyInstance,
  { parse = parseFeed, now = Date.now }: RefresherDeps = {},
): FeedRefresher {
  let running: Promise<FeedRefreshResult[]> | null = null;
  let lastStartedAt = Number.NEGATIVE_INFINITY;
  const syncing = new Map<string, Promise<void>>();

  function syncOnce(url: string): Promise<void> {
    const current = syncing.get(url);
    if (current) return current;
    const started = syncFeed(app, url, parse, new Date(now())).finally(() => {
      syncing.delete(url);
    });
    syncing.set(url, started);
    return started;
  }

  async function run(): Promise<FeedRefreshResult[]> {
    const results: FeedRefreshResult[] = [];
    try {
      for (const url of allowedFeedUrls(app.config)) {
        try {
          await syncOnce(url);
          results.push({ url, ok: true });
        } catch (error: unknown) {
          // One broken source must not stop the others
          app.log.error({ url, err: normalizeError(error).message }, "feed: refresh failed");
          results.push({ url, ok: false });
        }
      }
    } catch (error: unknown) {
      // Never reject: callers start this without awaiting it. Each source has its own catch
      // above; this one is for anything outside it (reading the source list, the logger)
      app.log.error({ err: normalizeError(error).message }, "feed: refresh run failed");
    }
    return results;
  }

  function refreshAll(): Promise<FeedRefreshResult[]> {
    if (running) return running;
    lastStartedAt = now();
    running = run().finally(() => {
      running = null;
    });
    return running;
  }

  function refreshIfStale(updatedAt: Date): boolean {
    const staleMs = app.config.FEEDS_STALE_MINUTES * MS_PER_MINUTE;
    const current = now();
    if (running) return false;
    if (current - updatedAt.getTime() < staleMs) return false;
    if (current - lastStartedAt < staleMs) return false;
    // Not awaited: the visitor gets the stored items now
    void refreshAll();
    return true;
  }

  async function idle(maxWaitMs = SHUTDOWN_WAIT_MS): Promise<void> {
    // `syncing` also holds first reads that no run started
    const pending: Promise<unknown>[] = [...syncing.values()];
    if (running) pending.push(running);
    if (pending.length === 0) return;
    const settled = Promise.allSettled(pending);
    const timeout = new AbortController();
    try {
      await Promise.race([settled, delay(maxWaitMs, undefined, { signal: timeout.signal })]);
    } finally {
      // Stop the timer so it does not keep the process alive after the refresh ended
      timeout.abort();
    }
  }

  return { refreshAll, syncOnce, isSyncing: (url) => syncing.has(url), refreshIfStale, idle };
}
