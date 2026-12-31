import type { FeedItem, Prisma, PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { normalizeError } from "../../utils/errors.js";
import { getPrisma } from "../../utils/prisma.js";
import { withRetry } from "../../utils/retry.js";
import { UpstreamError } from "../../utils/safe-fetch.js";
import { hasLoneSurrogate } from "../../utils/unicode.js";
import { parseFeed } from "./feedParser.js";
import { feedTextHtml } from "./feedText.js";
import { storyImageOf } from "./storyImage.js";

const PARSE_RETRIES = 3;
const PARSE_RETRY_MIN_TIMEOUT_MS = 700;
/** Checked before `URL` parses a link: a host of 20 000 non-ASCII characters took 0.7 s of CPU. */
const MAX_LINK_LENGTH = 2048;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * What a feed parser returns; `parseFeed` (rss-parser output) fits this shape. The text
 * fields are read through `textOf`: rss-parser gives an object for an empty element with an
 * attribute.
 */
export type ParsedFeed = {
  title?: unknown;
  items?: Array<{
    link?: unknown;
    title?: unknown;
    content?: unknown;
    "content:encoded"?: unknown;
    pubDate?: unknown;
    guid?: unknown;
    // rss-parser shapes, read only by `storyImageOf`
    mediaContent?: unknown;
    mediaThumbnail?: unknown;
    enclosure?: unknown;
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
  image: string | null;
};

/** `updatedAt` of a feed row whose first sync has not finished: older than any stale window. */
export const NEVER_SYNCED = new Date(0);

// Newest first; items without a date sort last (MongoDB orders null lowest). `id` breaks ties
// (one batch shares `createdAt`), so a read and a prune agree on which items are the newest.
export const NEWEST_FIRST = [{ pubDate: "desc" }, { createdAt: "desc" }, { id: "desc" }] as const;

/** The oldest moment a news item may come from and still be served: `maxAgeDays` before `now`. */
export function freshCutoff(now: Date, maxAgeDays: number): Date {
  return new Date(now.getTime() - maxAgeDays * MS_PER_DAY);
}

/**
 * Items dated at or after `cutoff` ("gte": still served) or before it ("lt": expired). An item
 * without a date ages from when it was first stored (see `syncFeed`). Undated means null or, for a row created
 * without the field, unset, and each needs its own clause: `null` does not match an unset
 * field, and Prisma's MongoDB date comparison counts both as older than any date.
 * Both sides are written out rather than negated, so no row can match both or neither.
 */
export function itemsByAge(cutoff: Date, op: "gte" | "lt"): Prisma.FeedItemWhereInput {
  const stored = { createdAt: { [op]: cutoff } };
  return {
    OR: [
      { pubDate: { [op]: cutoff, not: null, isSet: true } },
      { pubDate: null, ...stored },
      { pubDate: { isSet: false }, ...stored },
    ],
  };
}

/**
 * The items the feed serves: from a configured feed and not expired, the same rule as
 * `readStoredFeed`. The feed list also stops at `FEED_RESPONSE_LIMIT`; that cut is for the
 * list only, so a fresh item past it can still be read.
 */
function servedItemsWhere(
  app: FastifyInstance,
  allowedFeeds: ReadonlySet<string>,
  now: Date,
): Prisma.FeedItemWhereInput {
  return {
    feed: { url: { in: [...allowedFeeds] } },
    ...itemsByAge(freshCutoff(now, app.config.FEEDS_MAX_AGE_DAYS), "gte"),
  };
}

export type ServedItem = { link: string };

/** The served item with this id, or null when it is unknown, expired or from a removed feed. */
export function findServedItem(
  app: FastifyInstance,
  allowedFeeds: ReadonlySet<string>,
  id: string,
  now: Date = new Date(),
): Promise<ServedItem | null> {
  return getPrisma(app).feedItem.findFirst({
    where: { id, ...servedItemsWhere(app, allowedFeeds, now) },
    select: { link: true },
  });
}

/** The stored picture of the served item with this id; null when either is missing. */
export async function findServedImage(
  app: FastifyInstance,
  allowedFeeds: ReadonlySet<string>,
  id: string,
): Promise<string | null> {
  const item = await getPrisma(app).feedItem.findFirst({
    where: { id, ...servedItemsWhere(app, allowedFeeds, new Date()) },
    select: { image: true },
  });
  return item?.image ?? null;
}

function canonicalHref(value: string): string | null {
  try {
    return new URL(value).href;
  } catch {
    return null;
  }
}

/**
 * The served item whose link names the same URL as `url` once both are normalised. The site
 * sends `new URL(link).href`, while a feed may store `https://site.com` or an uppercase host,
 * so a plain string match would miss them. Reads every served link (at most
 * `FEEDS_KEEP_PER_FEED` per configured feed); only the old `?url=` route uses it.
 */
export async function findServedItemByUrl(
  app: FastifyInstance,
  allowedFeeds: ReadonlySet<string>,
  url: string,
  now: Date = new Date(),
): Promise<ServedItem | null> {
  const wanted = canonicalHref(url);
  if (wanted === null) return null;
  const items = await getPrisma(app).feedItem.findMany({
    where: servedItemsWhere(app, allowedFeeds, now),
    select: { link: true },
  });
  return items.find((item) => canonicalHref(item.link) === wanted) ?? null;
}

/** Only an `http` or `https` address: the site shows it as a link and the article is read from it. */
function isWebLink(value: string): boolean {
  if (value.length > MAX_LINK_LENGTH) return false;
  const href = canonicalHref(value);
  return href !== null && /^https?:/.test(href);
}

/**
 * The text of a feed element; one that is not text counts as missing, and so does one with half of
 * a surrogate pair: Prisma refuses to store it, and one such value could stop the whole feed.
 */
function textOf(value: unknown): string | null {
  return typeof value === "string" && !hasLoneSurrogate(value) ? value : null;
}

/** A date from the feed, or null when it is missing or not a date ("Invalid Date" breaks the write). */
function toValidDate(value: string | null): Date | null {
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
 * Items worth storing: with an `http` or `https` link, once per link (the first one wins, as the
 * stored row is keyed by link), not dated before `cutoff`, at most `keep`, newest first. A large
 * feed (up to the 2 MB fetch limit) would otherwise be written in full and then mostly pruned.
 * Only what is left after that cut has its content cleaned, which costs CPU.
 */
export function toItemData(
  raw: ParsedFeed,
  keep: number,
  cutoff: Date,
  feedUrl?: string,
): FeedItemData[] {
  const out: FeedItemData[] = [];
  const seen = new Set<string>();
  for (const item of raw.items ?? []) {
    const link = textOf(item.link);
    if (!link || seen.has(link) || !isWebLink(link)) continue;
    seen.add(link);
    const pubDate = toValidDate(textOf(item.pubDate));
    if (pubDate && pubDate < cutoff) continue; // too old to serve, so not stored
    out.push({
      link,
      title: textOf(item.title),
      content: textOf(item["content:encoded"]) ?? textOf(item.content),
      pubDate,
      guid: textOf(item.guid),
      // Relative media URLs resolve against the feed URL; without one they are refused
      image: storyImageOf(item, feedUrl),
    });
  }
  return out
    .sort(byNewest)
    .slice(0, keep)
    .map((item) => ({ ...item, content: feedTextHtml(item.content) }));
}

/**
 * The stored feed with its newest `FEED_RESPONSE_LIMIT` items not older than
 * `FEEDS_MAX_AGE_DAYS`, or null when it was never fetched. The age filter is applied here too,
 * so items that expired since the last refresh are never served.
 */
export async function readStoredFeed(
  app: FastifyInstance,
  url: string,
  now: Date = new Date(),
): Promise<StoredFeed | null> {
  const cutoff = freshCutoff(now, app.config.FEEDS_MAX_AGE_DAYS);
  const feed = await getPrisma(app).feed.findUnique({
    where: { url },
    include: {
      items: {
        where: itemsByAge(cutoff, "gte"),
        orderBy: [...NEWEST_FIRST],
        take: app.config.FEED_RESPONSE_LIMIT,
      },
    },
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
 * Fetches a feed, stores its items, deletes those older than `FEEDS_MAX_AGE_DAYS` (except undated
 * ones the source still lists: they stay hidden by the read filter) and prunes the rest to
 * `FEEDS_KEEP_PER_FEED`; hidden rows sort last, so the prune never drops a served item for them.
 * Bumps `Feed.updatedAt`, which is what the stale check reads, only after the items are written
 * and the expired ones deleted. Throws when the source fails or no item could be stored;
 * stored items stay as they were and the feed stays stale.
 */
export async function syncFeed(
  app: FastifyInstance,
  url: string,
  parse: FeedParser = parseFeed,
  now: Date = new Date(),
): Promise<void> {
  const prisma = getPrisma(app);
  const keep = app.config.FEEDS_KEEP_PER_FEED;
  const cutoff = freshCutoff(now, app.config.FEEDS_MAX_AGE_DAYS);
  const raw = await withRetry(() => parse(app, url), PARSE_RETRIES, PARSE_RETRY_MIN_TIMEOUT_MS);
  const items = toItemData(raw, keep, cutoff, url);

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
          // Only a valid RSS image replaces the stored one: a picture found by the image
          // lookup is never reset to null by a later sync
          ...(item.image ? { image: item.image } : {}),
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

  // An expired undated item the source still lists keeps its row (hidden by its old `createdAt`):
  // deleted, it would be stored again as new by the next refresh and served for another window
  const listedUndated = items.filter((item) => item.pubDate === null).map((item) => item.link);
  const { count: expired } = await prisma.feedItem.deleteMany({
    where: { feedId: feed.id, link: { notIn: listedUndated }, ...itemsByAge(cutoff, "lt") },
  });

  const title = textOf(raw.title);
  await prisma.feed.update({
    where: { id: feed.id },
    // Set explicitly: the stale check reads it even when nothing else changed.
    // A fetch without a readable <title> keeps the stored one
    data: { updatedAt: new Date(), ...(title ? { title } : {}) },
  });

  const pruned = await pruneFeed(prisma, feed.id, keep);
  app.log.info({ url, parsed: items.length, failed, expired, pruned }, "feed: synced");
}

/** Whether the feed was ever collected in full: a row is written before its items. */
export function isSynced(feed: StoredFeed): boolean {
  return feed.updatedAt.getTime() !== NEVER_SYNCED.getTime();
}

/**
 * The stored feed, or, the first time a feed is asked for, fetched and stored now (through the
 * refresher, so parallel first reads and the boot-time cron run share one fetch).
 * Later refreshes run in the background (see feedRefresh.ts); only `forceFeed` collects a feed
 * that is already stored inside a request.
 */
export async function getOrParseFeed(app: FastifyInstance, url: string): Promise<StoredFeed> {
  const stored = await readStoredFeed(app, url);
  // An empty row is served only when it is a real, synced feed with no items. The row is
  // written before its items, so a read during the very first sync (the boot-time run after
  // Render wakes up) waits for that sync, and a row whose first sync failed counts as missing.
  // Items are written newest first, so a partly written feed already shows the newest ones
  const synced = stored !== null && isSynced(stored);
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

/**
 * The feed after a forced sync, at most one a minute (see `FeedRefresher.forceSync`). When the
 * source fails, or failed less than a minute ago, the stored items are served, as a plain read
 * does; with nothing stored that is an upstream error.
 */
export async function forceFeed(app: FastifyInstance, url: string): Promise<StoredFeed> {
  let failure: unknown = new UpstreamError(
    "The feed could not be collected less than a minute ago",
  );
  try {
    await app.feedRefresher.forceSync(url);
  } catch (error: unknown) {
    app.log.error({ url, err: normalizeError(error).message }, "feed: forced refresh failed");
    failure = error;
  }
  const stored = await readStoredFeed(app, url);
  if (stored && (stored.items.length > 0 || isSynced(stored))) return stored;
  throw failure;
}
