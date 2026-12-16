import type { Prisma } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { normalizeError } from "../../utils/errors.js";
import { getPrisma } from "../../utils/prisma.js";
import {
  isHtmlContentType,
  isSuccessStatus,
  type SafeFetchOptions,
  type SafeFetchResult,
  safeFetch,
  UnsafeUrlError,
} from "../../utils/safe-fetch.js";
import { freshCutoff, itemsByAge, NEWEST_FIRST } from "./feedService.js";
import { metaImageOf } from "./storyImage.js";

/**
 * Image lookup: after a feed sync, reads the `<head>` of stories that have no picture yet and
 * stores the one named in their `<meta>` tags. Runs in the background (never on the path a
 * `/api/feed` answer waits for), bounded in count, concurrency, size and time.
 */

/** Deadline of one page fetch. */
export const LOOKUP_TIMEOUT_MS = 5_000;
/** At most this much of a page is read (it stops earlier at `</head>`). */
export const LOOKUP_MAX_BYTES = 512 * 1024;
/** Tries per story; a final outcome sets the counter straight to this. */
export const LOOKUP_MAX_ATTEMPTS = 3;
/** A transient failure is tried again no sooner than this (inclusive). */
export const LOOKUP_RETRY_AFTER_MS = 60 * 60_000;
/** Page fetches running at once in the whole process. */
export const LOOKUP_CONCURRENCY = 3;

const PAGE_ACCEPT = "text/html, application/xhtml+xml;q=0.9";
const HTTP_SERVER_ERROR_MIN = 500;
const HTTP_SERVER_ERROR_MAX = 599;
/** 408 Request Timeout, 425 Too Early, 429 Too Many Requests: worth another try later. */
const TRANSIENT_STATUSES = new Set([408, 425, 429]);

/** Runs `task` when a slot is free; at most `concurrency` tasks run at once. */
export type Limiter = <T>(task: () => Promise<T>) => Promise<T>;

export function createLimiter(concurrency: number): Limiter {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active < concurrency) active += 1;
    // The slot is handed over by the task that ends, so a new caller cannot take it in between
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

export type LookupContext = {
  /** One clock value per run: the retry gate and `imageCheckedAt` both use it. */
  now: Date;
  limiter: Limiter;
  /** True once the app is shutting down: no new fetch, no write. */
  isClosing: () => boolean;
};

export type LookupSummary = {
  tried: number;
  found: number;
  final: number;
  transient: number;
  /** The write matched nothing: the row was pruned, already written, or got an RSS image. */
  skippedPruned: number;
  /** The write threw (database error): the row stays pending and is tried on a later run. */
  writeFailed: number;
};

export type FetchPage = (url: string, options: SafeFetchOptions) => Promise<SafeFetchResult>;
export type LookupDeps = { fetchPage?: FetchPage; timeoutMs?: number };

export type LookupOutcome = "done" | "final" | "transient";
export type PageAttempt = { ok: true; page: SafeFetchResult } | { ok: false; error: unknown };
export type Classified = { outcome: "done"; image: string } | { outcome: "final" | "transient" };

function isTransientStatus(status: number): boolean {
  if (TRANSIENT_STATUSES.has(status)) return true;
  return status >= HTTP_SERVER_ERROR_MIN && status <= HTTP_SERVER_ERROR_MAX;
}

/** The one outcome table (see the plan): what a page fetch means for the story's picture. */
export function classify(attempt: PageAttempt): Classified {
  if (!attempt.ok) {
    // A refused address (any hop) or a link that is not http(s) will not change by itself;
    // timeouts, network and DNS errors, and anything unknown may
    return { outcome: attempt.error instanceof UnsafeUrlError ? "final" : "transient" };
  }
  const { page } = attempt;
  if (isSuccessStatus(page.status)) {
    if (!isHtmlContentType(page.contentType)) return { outcome: "final" };
    const image = metaImageOf(page.body, page.url);
    return image ? { outcome: "done", image } : { outcome: "final" };
  }
  return { outcome: isTransientStatus(page.status) ? "transient" : "final" };
}

/** Unset or null: `null` alone does not match a field the document lacks (legacy rows). */
function emptyField(
  field: "image" | "imageAttempts" | "imageCheckedAt",
): Prisma.FeedItemWhereInput {
  return { OR: [{ [field]: null }, { [field]: { isSet: false } }] };
}

/** Stories of the feed still waiting for a picture, as of `now` (see «Lookup states»). */
function pendingWhere(feedId: string, now: Date, maxAgeDays: number): Prisma.FeedItemWhereInput {
  const retryFrom = new Date(now.getTime() - LOOKUP_RETRY_AFTER_MS);
  return {
    feedId,
    // One AND list: two OR keys in one object would overwrite each other
    AND: [
      itemsByAge(freshCutoff(now, maxAgeDays), "gte"),
      emptyField("image"),
      { OR: [emptyField("imageAttempts"), { imageAttempts: { lt: LOOKUP_MAX_ATTEMPTS } }] },
      { OR: [emptyField("imageCheckedAt"), { imageCheckedAt: { lte: retryFrom } }] },
    ],
  };
}

type Target = {
  id: string;
  link: string;
  imageAttempts: number | null;
  imageCheckedAt: Date | null;
};

/** The write only lands when the row is still as it was read (prune, parallel run, RSS image). */
function unchangedWhere(target: Target): Prisma.FeedItemWhereInput {
  return {
    id: target.id,
    AND: [
      emptyField("image"),
      target.imageAttempts === null
        ? emptyField("imageAttempts")
        : { imageAttempts: target.imageAttempts },
      target.imageCheckedAt === null
        ? emptyField("imageCheckedAt")
        : { imageCheckedAt: target.imageCheckedAt },
    ],
  };
}

function dataFor(
  result: Classified,
  target: Target,
  now: Date,
): Prisma.FeedItemUpdateManyMutationInput {
  const next = (target.imageAttempts ?? 0) + 1;
  if (result.outcome === "done") {
    return { image: result.image, imageCheckedAt: now, imageAttempts: next };
  }
  const attempts = result.outcome === "final" ? LOOKUP_MAX_ATTEMPTS : next;
  return { imageCheckedAt: now, imageAttempts: attempts };
}

/** The host only: a full URL can carry tokens, and logs leave the server. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid";
  }
}

/**
 * Looks up pictures for up to `FEED_IMAGE_LOOKUPS` pending stories of one feed, newest first.
 * Page fetches share `ctx.limiter`; the target read and the writes run outside it.
 */
export async function lookupStoryImages(
  app: FastifyInstance,
  url: string,
  ctx: LookupContext,
  deps: LookupDeps = {},
): Promise<LookupSummary> {
  const { fetchPage = safeFetch, timeoutMs = LOOKUP_TIMEOUT_MS } = deps;
  const summary: LookupSummary = {
    tried: 0,
    found: 0,
    final: 0,
    transient: 0,
    skippedPruned: 0,
    writeFailed: 0,
  };
  const take = app.config.FEED_IMAGE_LOOKUPS;
  if (take === 0 || ctx.isClosing()) return summary;

  const prisma = getPrisma(app);
  const feed = await prisma.feed.findUnique({ where: { url }, select: { id: true } });
  if (!feed) return summary;
  const targets: Target[] = await prisma.feedItem.findMany({
    where: pendingWhere(feed.id, ctx.now, app.config.FEEDS_MAX_AGE_DAYS),
    orderBy: [...NEWEST_FIRST],
    take,
    select: { id: true, link: true, imageAttempts: true, imageCheckedAt: true },
  });

  const lookupOne = async (target: Target): Promise<void> => {
    const attempt = await ctx.limiter(async (): Promise<PageAttempt | null> => {
      // Checked after the task leaves the queue: queued tasks do not fetch after shutdown
      if (ctx.isClosing()) return null;
      try {
        const page = await fetchPage(target.link, {
          // Read at every call: tests widen the address policy after the app is built
          ...app.articleFetchOptions,
          accept: PAGE_ACCEPT,
          timeoutMs,
          maxBytes: LOOKUP_MAX_BYTES,
          stopAtHead: true,
        });
        return { ok: true, page };
      } catch (error: unknown) {
        return { ok: false, error };
      }
    });
    if (attempt === null || ctx.isClosing()) return;
    summary.tried += 1;
    let result: Classified;
    try {
      result = classify(attempt);
    } catch (error: unknown) {
      // The page is untrusted input: a parser crash on it will not change by itself
      app.log.debug(
        { host: hostOf(target.link), err: normalizeError(error).name },
        "feed image: unreadable",
      );
      result = { outcome: "final" };
    }
    let written: number;
    try {
      const { count } = await prisma.feedItem.updateMany({
        where: unchangedWhere(target),
        data: dataFor(result, target, ctx.now),
      });
      written = count;
    } catch (error: unknown) {
      // One failed write must not end the run: the other stories still get their turn
      summary.writeFailed += 1;
      const err = normalizeError(error).name;
      app.log.debug({ host: hostOf(target.link), err }, "feed image: write failed");
      return;
    }
    if (written === 0) {
      summary.skippedPruned += 1;
      return;
    }
    if (result.outcome === "done") {
      summary.found += 1;
      return;
    }
    summary[result.outcome] += 1;
    const err = attempt.ok ? undefined : normalizeError(attempt.error).name;
    app.log.debug({ host: hostOf(target.link), outcome: result.outcome, err }, "feed image: none");
  };

  // allSettled: the run (and the refresher's `looking` entry) lasts until every story is done
  await Promise.allSettled(targets.map(lookupOne));
  if (summary.tried > 0) app.log.info({ host: hostOf(url), ...summary }, "feed image: lookup done");
  return summary;
}
