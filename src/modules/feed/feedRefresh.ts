import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import { normalizeError } from "../../utils/errors.js";
import { parseFeed } from "./feedParser.js";
import { type FeedParser, syncFeed } from "./feedService.js";
import { createLimiter, LOOKUP_CONCURRENCY, type LookupContext } from "./imageLookup.js";
import { allowedFeedUrls } from "./sources.js";

const MS_PER_MINUTE = 60_000;
/**
 * `?force=1` readers and background refreshes together fetch a feed at most once in this time.
 * Only a plain first read of a feed with nothing stored does not wait for it.
 */
const SYNC_PAUSE_MS = MS_PER_MINUTE;
/** On shutdown, how long to wait for a running refresh before Prisma disconnects anyway. */
export const SHUTDOWN_WAIT_MS = 5_000;

export type FeedRefreshResult = { url: string; ok: boolean };

export type FeedRefresher = {
  /**
   * Refreshes every configured feed, one after another. A call during a run joins that run. A
   * feed whose last sync started less than a minute ago is skipped and left out of the results.
   */
  refreshAll(): Promise<FeedRefreshResult[]>;
  /**
   * Fetches and stores one feed; a call while the same URL is syncing (a parallel first read,
   * the boot-time run) joins that sync. Rejects when the source fails.
   */
  syncOnce(url: string): Promise<void>;
  /**
   * `syncOnce`, but at most once a minute per feed for all callers together: a sync that is
   * running is joined, and after one started less than a minute ago, successful or not, nothing
   * is fetched. `url` must be a configured feed.
   */
  forceSync(url: string): Promise<void>;
  /** True while `syncOnce(url)` is fetching or writing this feed. */
  isSyncing(url: string): boolean;
  /**
   * Starts `refreshAll` in the background when the feed is older than `FEEDS_STALE_MINUTES` and
   * no refresh started within that time (a failing source is not retried on every request).
   * Returns at once; true when a refresh was started.
   */
  refreshIfStale(updatedAt: Date): boolean;
  /**
   * Resolves when no refresh or image lookup is running, or after `maxWaitMs` (a hung source
   * must not block shutdown).
   */
  idle(maxWaitMs?: number): Promise<void>;
  /** Shutdown: no new image lookup starts, and running ones stop before their next fetch or write. */
  close(): void;
};

/** The image lookup of one feed; the real one is `lookupStoryImages` (wired by feed.plugin). */
export type LookupImages = (url: string, ctx: LookupContext) => Promise<unknown>;

type RefresherDeps = { parse?: FeedParser; now?: () => number; lookupImages?: LookupImages };

/** Remembers when the last sync of each feed started, successful or not (configured feeds only). */
function createPause(now: () => number) {
  const startedAt = new Map<string, number>();
  return {
    start(url: string): Date {
      const at = now();
      startedAt.set(url, at);
      return new Date(at);
    },
    /** True for a minute after the start. */
    isOn(url: string): boolean {
      return now() - (startedAt.get(url) ?? Number.NEGATIVE_INFINITY) < SYNC_PAUSE_MS;
    },
  };
}

// The default: tests that build a refresher without a lookup make no page request
const noLookup: LookupImages = async () => undefined;

/**
 * The free Render instance sleeps after ~15 minutes idle, and a sleeping instance runs no cron.
 * So the cron job and the first read after waking both refresh, through this one object, which
 * makes sure only one `refreshAll` runs at a time, and only one sync per feed.
 */
export function createFeedRefresher(
  app: FastifyInstance,
  { parse = parseFeed, now = Date.now, lookupImages = noLookup }: RefresherDeps = {},
): FeedRefresher {
  let running: Promise<FeedRefreshResult[]> | null = null;
  let lastStartedAt = Number.NEGATIVE_INFINITY;
  let closing = false;
  const syncing = new Map<string, Promise<void>>();
  const pause = createPause(now);
  const looking = new Map<string, Promise<void>>();
  // One limiter for every feed: at most LOOKUP_CONCURRENCY page fetches in the process
  const limiter = createLimiter(LOOKUP_CONCURRENCY);

  /** Starts the image lookup of a synced feed in the background. Never throws, never awaited. */
  function startLookup(url: string): void {
    try {
      // A lookup of this feed still running covers it: the next sync starts a new one
      if (closing || looking.has(url)) return;
      const ctx: LookupContext = { now: new Date(now()), limiter, isClosing: () => closing };
      const started = Promise.resolve()
        .then(() => lookupImages(url, ctx))
        .then(
          () => undefined,
          (error: unknown) => {
            // The name only: a message can carry the story URL
            app.log.warn({ url, err: normalizeError(error).name }, "feed image: lookup failed");
          },
        )
        .finally(() => {
          looking.delete(url);
        });
      looking.set(url, started);
    } catch (error: unknown) {
      app.log.warn({ url, err: normalizeError(error).name }, "feed image: lookup not started");
    }
  }

  function syncOnce(url: string): Promise<void> {
    const current = syncing.get(url);
    if (current) return current;
    // The promise is the sync only: a first `/api/feed` read never waits for the lookup
    const started = syncFeed(app, url, parse, pause.start(url))
      .then(() => {
        startLookup(url);
      })
      .finally(() => {
        syncing.delete(url);
      });
    syncing.set(url, started);
    return started;
  }

  /** The feed was fetched within the last minute, and that sync is over: there is none to join. */
  const isPaused = (url: string): boolean => !syncing.has(url) && pause.isOn(url);

  async function forceSync(url: string): Promise<void> {
    if (!isPaused(url)) await syncOnce(url);
  }

  async function run(): Promise<FeedRefreshResult[]> {
    const results: FeedRefreshResult[] = [];
    try {
      for (const url of allowedFeedUrls(app.config)) {
        if (isPaused(url)) continue;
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
    // A run that would skip every feed must not count as the refresh of this stale window
    if ([...allowedFeedUrls(app.config)].every(isPaused)) return false;
    // Not awaited: the visitor gets the stored items now
    void refreshAll();
    return true;
  }

  async function idle(maxWaitMs = SHUTDOWN_WAIT_MS): Promise<void> {
    // `syncing` also holds first reads that no run started
    const pending: Promise<unknown>[] = [...syncing.values(), ...looking.values()];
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

  return {
    refreshAll,
    syncOnce,
    forceSync,
    isSyncing: (url) => syncing.has(url),
    refreshIfStale,
    idle,
    close: () => {
      closing = true;
    },
  };
}
