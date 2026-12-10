import type { FeedItem, PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { normalizeError } from "../../utils/errors.js";
import { getPrisma } from "../../utils/prisma.js";
import { withRetry } from "../../utils/retry.js";
import { parseFeed } from "./feedParser.js";

const PARSE_RETRIES = 3;
const PARSE_RETRY_MIN_TIMEOUT_MS = 700;

/** What a feed parser returns; `parseFeed` (rss-parser output) fits this shape. */
export type ParsedFeed = {
  title?: string;
  items?: Array<{
    link?: string;
    title?: string;
    content?: string;
    "content:encoded"?: string;
    pubDate?: string;
    guid?: string;
  }>;
};
export type FeedParser = (app: FastifyInstance, url: string) => Promise<ParsedFeed>;

export type StoredFeed = { title: string | null; updatedAt: Date; items: FeedItem[] };

type FeedItemData = {
  link: string;
  title: string | null;
  content: string | null;
  pubDate: Date | null;
  guid: string | null;
};

/** `updatedAt` of a feed row whose first sync has not finished: older than any stale window. */
export const NEVER_SYNCED = new Date(0);

// Newest first; items without a date sort last (MongoDB orders null lowest). `id` breaks ties
// (one batch shares `createdAt`), so a read and a prune agree on which items are the newest.
const NEWEST_FIRST = [{ pubDate: "desc" }, { createdAt: "desc" }, { id: "desc" }] as const;

/** A date from the feed, or null when it is missing or not a date ("Invalid Date" breaks the write). */
function toValidDate(value: string | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Newest dated items first, undated last: the primary order of the database read and prune.
 * Ties keep the feed's order here, while the database breaks them by `createdAt` and `id`; with
 * a tie across the `keep` cut the two may keep different items, still at most `keep`.
 */
function byNewest(a: FeedItemData, b: FeedItemData): number {
  const timeA = a.pubDate?.getTime() ?? Number.NEGATIVE_INFINITY;
  const timeB = b.pubDate?.getTime() ?? Number.NEGATIVE_INFINITY;
  if (timeA === timeB) return 0; // also two undated items (-Infinity - -Infinity is NaN)
  return timeB - timeA;
}

/**
 * Items worth storing: with a link, once per link (the first one wins, as the stored row is
 * keyed by link), at most `keep`, newest first. A large feed (up to the 2 MB fetch limit)
 * would otherwise be written in full and then mostly pruned.
 */
export function toItemData(raw: ParsedFeed, keep: number): FeedItemData[] {
  const out: FeedItemData[] = [];
  const seen = new Set<string>();
  for (const item of raw.items ?? []) {
    if (!item.link || seen.has(item.link)) continue;
    seen.add(item.link);
    out.push({
      link: item.link,
      title: item.title ?? null,
      content: item["content:encoded"] ?? item.content ?? null,
      pubDate: toValidDate(item.pubDate),
      guid: item.guid ?? null,
    });
  }
  return out.sort(byNewest).slice(0, keep);
}

/** The stored feed with its newest `FEED_RESPONSE_LIMIT` items, or null when it was never fetched. */
export async function readStoredFeed(
  app: FastifyInstance,
  url: string,
): Promise<StoredFeed | null> {
  const feed = await getPrisma(app).feed.findUnique({
    where: { url },
    include: { items: { orderBy: [...NEWEST_FIRST], take: app.config.FEED_RESPONSE_LIMIT } },
  });
  if (!feed) return null;
  return { title: feed.title, updatedAt: feed.updatedAt, items: feed.items };
}

/** Deletes all but the newest `keep` items of a feed, so the table cannot grow without bound. */
export async function pruneFeed(
  prisma: PrismaClient,
  feedId: string,
  keep: number,
): Promise<number> {
  const stale = await prisma.feedItem.findMany({
    where: { feedId },
    orderBy: [...NEWEST_FIRST],
    skip: keep,
    select: { id: true },
  });
  if (stale.length === 0) return 0;
  const { count } = await prisma.feedItem.deleteMany({
    where: { id: { in: stale.map((item) => item.id) } },
  });
  return count;
}

/**
 * Fetches a feed, stores its items and prunes the oldest. Bumps `Feed.updatedAt`, which is what
 * the stale check reads, only after the items are written. Throws when the source fails or no
 * item could be stored; stored items stay as they were and the feed stays stale.
 */
export async function syncFeed(
  app: FastifyInstance,
  url: string,
  parse: FeedParser = parseFeed,
): Promise<void> {
  const prisma = getPrisma(app);
  const keep = app.config.FEEDS_KEEP_PER_FEED;
  const raw = await withRetry(() => parse(app, url), PARSE_RETRIES, PARSE_RETRY_MIN_TIMEOUT_MS);
  const items = toItemData(raw, keep);

  // Atomic, so parallel creators get one row. The empty update leaves `updatedAt` as it is (it is
  // bumped below, after the items); a new row counts as never synced, so a failed sync is retried
  const feed = await prisma.feed.upsert({
    where: { url },
    update: {},
    create: { url, title: null, updatedAt: NEVER_SYNCED },
  });

  let failed = 0;
  for (const item of items) {
    try {
      await prisma.feedItem.upsert({
        where: { feedId_link: { feedId: feed.id, link: item.link } },
        update: {
          title: item.title,
          content: item.content,
          pubDate: item.pubDate,
          guid: item.guid,
        },
        create: { ...item, feedId: feed.id },
      });
    } catch (error: unknown) {
      failed += 1;
      app.log.warn(
        { url, link: item.link, err: normalizeError(error).message },
        "feed: item not stored",
      );
    }
  }

  if (items.length > 0 && failed === items.length) {
    // Nothing was stored (the database is down?): report it as a failed refresh, not a success
    throw new Error(`feed: no item of ${url} could be stored`);
  }

  await prisma.feed.update({
    where: { id: feed.id },
    // Set explicitly: the stale check reads it even when nothing else changed.
    // A fetch without a <title> keeps the stored one
    data: { updatedAt: new Date(), ...(raw.title ? { title: raw.title } : {}) },
  });

  const pruned = await pruneFeed(prisma, feed.id, keep);
  app.log.info({ url, parsed: items.length, failed, pruned }, "feed: synced");
}

/**
 * The stored feed, or, the first time a feed is asked for, fetched and stored now (through the
 * refresher, so parallel first reads and the boot-time cron run share one fetch).
 * Later refreshes run in the background (see feedRefresh.ts), never inside a request.
 */
export async function getOrParseFeed(app: FastifyInstance, url: string): Promise<StoredFeed> {
  const stored = await readStoredFeed(app, url);
  // An empty row is served only when it is a real, synced feed with no items. The row is
  // written before its items, so a read during the very first sync (the boot-time run after
  // Render wakes up) waits for that sync, and a row whose first sync failed counts as missing.
  // Items are written newest first, so a partly written feed already shows the newest ones
  const synced = stored !== null && stored.updatedAt.getTime() !== NEVER_SYNCED.getTime();
  if (stored && (stored.items.length > 0 || (synced && !app.feedRefresher.isSyncing(url)))) {
    return stored;
  }

  try {
    await app.feedRefresher.syncOnce(url);
  } catch (error: unknown) {
    // A synced feed keeps serving what it has; a feed never delivered is an upstream error
    if (stored && synced) return stored;
    app.log.error({ url, err: normalizeError(error).message }, "feed: parse failed and no cache");
    // The original error: callers tell an upstream failure from a bug by its class
    throw error;
  }
  const fresh = await readStoredFeed(app, url);
  return fresh ?? { title: null, updatedAt: new Date(), items: [] };
}
