import type { FastifyInstance } from "fastify";
import {
  type IncomingEvent,
  MAX_STATS_RANGE_DAYS,
  type StatsQueryString,
  SUMMARY_WINDOW_DAYS,
} from "./schemas.js";
import {
  type AnalyticsRow,
  type AnalyticsStore,
  GROUP_KEYS,
  type GroupKey,
  METRIC_KEYS,
  type MetricKey,
  type StatsRequest,
  WIN_EVENTS,
} from "./store.js";
import type { StatRow } from "./types.js";

const DAY_MS = 86_400_000;
const DEFAULT_STATS_LIMIT = 100;
/** Upper bound of events waiting in memory; beyond it new events are dropped, not queued. */
export const MAX_BUFFERED_EVENTS = 5000;

export class InvalidStatsQueryError extends Error {}

/** Server time, not the client's: a client timestamp could be anything (and broke inserts). */
export function toRow(e: IncomingEvent, now = new Date()): AnalyticsRow {
  return {
    ts: now,
    event: e.event,
    adapter: e.adapter ?? "",
    adUnitCode: e.adUnitCode ?? "",
    bidder: e.bidder ?? "",
    creativeId: e.creativeId == null ? "" : String(e.creativeId),
    cpm: e.cpm ?? 0,
    cur: e.cur ?? "USD",
    uid: e.uid ?? "",
    sid: e.sid ?? "",
    page: e.page ?? "",
    ref: e.ref ?? "",
    adomain: e.adomain ?? [],
  };
}

/**
 * Batches events in memory and writes them in the background. The buffer is bounded and a
 * failed write is logged and dropped, never put back: with a store that is down, re-queueing
 * made memory grow with every visitor until the process restarted.
 */
export function createReporter(
  app: FastifyInstance,
  store: AnalyticsStore,
  opts: { batchSize: number; flushMs: number; maxBuffered?: number },
) {
  const maxBuffered = opts.maxBuffered ?? MAX_BUFFERED_EVENTS;
  let buf: AnalyticsRow[] = [];
  let timer: NodeJS.Timeout | null = null;
  let flushing: Promise<void> | null = null;
  let dropped = 0;

  async function write(rows: AnalyticsRow[]) {
    try {
      await store.insert(rows);
      app.metrics?.ingestCounter.inc({ source: store.name }, rows.length);
    } catch (err) {
      app.log.error({ err, n: rows.length, store: store.name }, "analytics insert failed, dropped");
    }
  }

  async function flush(): Promise<void> {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    // A loop, not one await: several callers may wait on the same write, and each must also
    // wait for the write started by the one that resumed first
    while (flushing) await flushing;
    if (buf.length === 0) return;
    const rows = buf;
    buf = [];
    if (dropped > 0) {
      app.log.warn({ dropped }, "analytics buffer full, events dropped");
      dropped = 0;
    }
    flushing = write(rows);
    await flushing;
    flushing = null;
  }

  function enqueue(rows: AnalyticsRow[]) {
    const room = Math.max(0, maxBuffered - buf.length);
    if (rows.length > room) dropped += rows.length - room;
    buf.push(...rows.slice(0, room));
    if (buf.length >= opts.batchSize) void flush();
    else if (!timer && buf.length > 0) {
      timer = setTimeout(() => void flush(), opts.flushMs);
      timer.unref();
    }
  }

  return { enqueue, flush, buffered: () => buf.length };
}

const csv = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/** Validates real calendar dates, `from <= to` and the maximum range. */
export function parseStatsQuery(q: StatsQueryString): StatsRequest {
  const from = new Date(`${q.from}T00:00:00Z`);
  const to = new Date(`${q.to}T00:00:00Z`);
  // V8 rolls impossible days over (`2026-04-31` becomes 1 May): compare back to the input
  const isReal = (d: Date, raw: string) =>
    !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === raw;
  if (!isReal(from, q.from) || !isReal(to, q.to)) {
    throw new InvalidStatsQueryError("from and to must be real dates (YYYY-MM-DD)");
  }
  if (from > to) throw new InvalidStatsQueryError("from must not be after to");
  const days = (to.getTime() - from.getTime()) / DAY_MS + 1;
  if (days > MAX_STATS_RANGE_DAYS) {
    throw new InvalidStatsQueryError(`The range must not exceed ${MAX_STATS_RANGE_DAYS} days`);
  }

  const groupBy = csv(q.groupBy ?? "day").filter((g): g is GroupKey =>
    (GROUP_KEYS as readonly string[]).includes(g),
  );
  const metrics = csv(q.metrics ?? "count").filter((m): m is MetricKey =>
    (METRIC_KEYS as readonly string[]).includes(m),
  );

  return {
    from,
    toExclusive: new Date(to.getTime() + DAY_MS),
    groupBy: groupBy.length ? [...new Set(groupBy)] : ["day"],
    metrics: metrics.length ? [...new Set(metrics)] : ["count"],
    limit: q.limit ?? DEFAULT_STATS_LIMIT,
  };
}

/** Site-wide totals for the public Advertise page. */
export type AudienceSummary = {
  /** First day of the window, `YYYY-MM-DD` (UTC). */
  from: string;
  /** Last day of the window (today), `YYYY-MM-DD` (UTC). */
  to: string;
  pageViews: number;
  auctions: number;
  bids: number;
  wins: number;
};

export type SummaryWindow = { from: Date; toExclusive: Date; fromDay: string; toDay: string };

/** Event names sent by the frontend (`modules/analytics.module.js`) for each counted total. */
const SUMMARY_EVENTS = {
  pageViews: "pageLoad",
  auctions: "auctionInit",
  bids: "bidResponse",
} as const;

const isoDay = (d: Date): string => d.toISOString().slice(0, 10);

/** The last SUMMARY_WINDOW_DAYS calendar days in UTC, today included. */
export function summaryWindow(now: Date): SummaryWindow {
  const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const from = new Date(todayStart - (SUMMARY_WINDOW_DAYS - 1) * DAY_MS);
  const toExclusive = new Date(todayStart + DAY_MS);
  return { from, toExclusive, fromDay: isoDay(from), toDay: isoDay(new Date(todayStart)) };
}

/**
 * Only the counted events are read: event names come from the public ingest route, so made-up
 * names must not be able to push the real ones past the row limit.
 */
export function summaryStatsRequest(window: SummaryWindow): StatsRequest {
  const events = [...Object.values(SUMMARY_EVENTS), ...WIN_EVENTS];
  return {
    from: window.from,
    toExclusive: window.toExclusive,
    groupBy: ["event"],
    metrics: ["count", "wins"],
    limit: events.length,
    events,
  };
}

/** A count from the store; anything else is an error (a 503), never shown as «0». */
function countOf(value: StatRow[string] | undefined): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  throw new Error(`analytics: unexpected count in a stats row: ${String(value)}`);
}

export function toAudienceSummary(rows: StatRow[], window: SummaryWindow): AudienceSummary {
  const countFor = (event: string) =>
    rows.reduce((sum, row) => (row.event === event ? sum + countOf(row.count) : sum), 0);
  return {
    from: window.fromDay,
    to: window.toDay,
    pageViews: countFor(SUMMARY_EVENTS.pageViews),
    auctions: countFor(SUMMARY_EVENTS.auctions),
    bids: countFor(SUMMARY_EVENTS.bids),
    // The store's own win definition (WIN_EVENTS), not a second one here
    wins: rows.reduce((sum, row) => sum + countOf(row.wins), 0),
  };
}

/**
 * Reuses one summary for `ttlMs` and for the same UTC day. Concurrent callers share the load in
 * flight; a failed load is not kept, so the next call tries again.
 */
export function createSummaryCache(
  load: (window: SummaryWindow) => Promise<AudienceSummary>,
  opts: { ttlMs: number; now?: () => Date },
): () => Promise<AudienceSummary> {
  const now = opts.now ?? (() => new Date());
  let cached: { day: string; expiresAt: number; value: Promise<AudienceSummary> } | undefined;

  return () => {
    const at = now();
    const window = summaryWindow(at);
    if (cached && cached.day === window.toDay && at.getTime() < cached.expiresAt) {
      return cached.value;
    }
    const value = load(window);
    // Callers share a load in flight, but at most for the cache time (a hung query must not
    // block the route for good); after a success the cache time starts again
    const entry = { day: window.toDay, expiresAt: at.getTime() + opts.ttlMs, value };
    cached = entry;
    value.then(
      () => {
        entry.expiresAt = now().getTime() + opts.ttlMs;
      },
      () => {
        if (cached === entry) cached = undefined;
      },
    );
    return value;
  };
}
