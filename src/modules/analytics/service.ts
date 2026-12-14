import type { FastifyInstance } from "fastify";
import {
  ANALYTICS_EVENTS,
  type IncomingEvent,
  MAX_STATS_RANGE_DAYS,
  STORED_ADOMAINS,
  STORED_BYTES,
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

/** A UTF-16 surrogate without its pair: not valid text, and not storable as UTF-8. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const REPLACEMENT_CHAR = "\uFFFD";

/**
 * `value` cut to at most `maxBytes` of UTF-8, never inside a character. A lone surrogate is
 * replaced by U+FFFD first (3 bytes), so the stored text is valid UTF-8 and the count exact.
 */
export function cutUtf8(value: string, maxBytes: number): string {
  const text = value.replace(LONE_SURROGATE, REPLACEMENT_CHAR);
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    bytes += Buffer.byteLength(char);
    if (bytes > maxBytes) break;
    end += char.length;
  }
  return text.slice(0, end);
}

const KNOWN_EVENTS: ReadonlySet<string> = new Set(ANALYTICS_EVENTS);

/** True for the event names that are stored (`ANALYTICS_EVENTS`). */
export function isAnalyticsEvent(name: string): boolean {
  return KNOWN_EVENTS.has(name);
}

/**
 * Server time, not the client's: a client timestamp could be anything (and broke inserts).
 * Every string is cut to its stored byte budget, so a row has a known maximum size.
 */
export function toRow(e: IncomingEvent, now = new Date()): AnalyticsRow {
  const cut = (value: string | null | undefined, maxBytes: number) =>
    value == null ? "" : cutUtf8(value, maxBytes);
  return {
    ts: now,
    event: e.event,
    adapter: cut(e.adapter, STORED_BYTES.id),
    adUnitCode: cut(e.adUnitCode, STORED_BYTES.adUnitCode),
    bidder: cut(e.bidder, STORED_BYTES.id),
    creativeId: e.creativeId == null ? "" : cutUtf8(String(e.creativeId), STORED_BYTES.creativeId),
    cpm: e.cpm ?? 0,
    cur: e.cur ?? "USD",
    uid: cut(e.uid, STORED_BYTES.id),
    sid: cut(e.sid, STORED_BYTES.id),
    page: cut(e.page, STORED_BYTES.url),
    ref: cut(e.ref, STORED_BYTES.url),
    adomain: (e.adomain ?? [])
      .slice(0, STORED_ADOMAINS)
      .map((d) => cutUtf8(d, STORED_BYTES.domain)),
  };
}

export type DropReason = "unknown_event" | "rate" | "stored_cap" | "buffer";

const MINUTE_MS = 60_000;
/** How often the stored-row count is read again. */
export const STORED_COUNT_REFRESH_MS = 60_000;
/** A count that takes longer fails: a stalled query must not hold requests or stop refreshes. */
export const STORED_COUNT_TIMEOUT_MS = 5_000;

export type IngestBudget = {
  /** How many of `n` events may be stored now; the rest are dropped for `reason`. */
  take(n: number): Promise<{ accepted: number; dropped: number; reason?: DropReason }>;
};

/**
 * The ingest budget across all clients. Two bounds, either one is enough to stop a flood:
 * - `perMinute` events in a fixed one-minute window (in memory: bounds bursts);
 * - `maxStored` rows in the store, read from the store itself, so it also holds after a restart.
 *   The first call waits for the first count; later calls use the last one (plus what was
 *   accepted since) and refresh it in the background at most every `refreshMs`. Until a count
 *   is known, or when it failed or took over `countTimeoutMs`, nothing is stored: the bound is
 *   never assumed to be fine. A count does not see rows still in the reporter buffer, so the
 *   store can pass the cap by at most that buffer (`MAX_BUFFERED_EVENTS`).
 */
export function createIngestBudget(opts: {
  perMinute: number;
  maxStored: number;
  countStored?: (() => Promise<number>) | undefined;
  onCountError?: (err: unknown) => void;
  refreshMs?: number;
  countTimeoutMs?: number;
  now?: () => number;
}): IngestBudget {
  const now = opts.now ?? Date.now;
  const refreshMs = opts.refreshMs ?? STORED_COUNT_REFRESH_MS;
  const countTimeoutMs = opts.countTimeoutMs ?? STORED_COUNT_TIMEOUT_MS;
  const countStored = opts.countStored;
  let windowStart = Number.NEGATIVE_INFINITY;
  let usedInWindow = 0;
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
    async take(n) {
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
      }
      const rateRoom = Math.max(0, opts.perMinute - usedInWindow);

      const accepted = Math.min(n, rateRoom, capRoom);
      usedInWindow += accepted;
      if (stored !== null) stored += accepted;
      const dropped = n - accepted;
      if (dropped === 0) return { accepted, dropped };
      return { accepted, dropped, reason: capRoom < rateRoom ? "stored_cap" : "rate" };
    },
  };
}

/** Rejects when `promise` has not settled after `ms`; the timer is cleared once it settles. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

type Schedule = (fn: () => void, ms: number) => void;
const scheduleUnref: Schedule = (fn, ms) => {
  setTimeout(fn, ms).unref();
};

/**
 * Counts dropped events in the metric at once, and logs them at most once a minute (a flood
 * must not turn into a flood of log lines). Drops held back in a minute are logged when it ends.
 */
export function createDropLog(
  app: FastifyInstance,
  now: () => number = Date.now,
  schedule: Schedule = scheduleUnref,
) {
  let pending: Partial<Record<DropReason, number>> = {};
  let loggedAt = Number.NEGATIVE_INFINITY;
  let timerSet = false;

  const untilNextLine = () => loggedAt + MINUTE_MS - now();

  function log() {
    loggedAt = now();
    app.log.warn({ dropped: pending }, "analytics events dropped");
    pending = {};
  }

  function setTimer() {
    timerSet = true;
    // Never longer than a minute, even if the wall clock was set back
    schedule(onTimer, Math.min(untilNextLine(), MINUTE_MS));
  }

  // A timer may fire after a line was already written in the meantime: it then waits again
  function onTimer() {
    timerSet = false;
    if (Object.keys(pending).length === 0) return;
    if (untilNextLine() <= 0) log();
    else setTimer();
  }

  return function record(reason: DropReason, n: number) {
    if (n <= 0) return;
    app.metrics?.droppedCounter.inc({ reason }, n);
    pending[reason] = (pending[reason] ?? 0) + n;
    if (untilNextLine() <= 0) log();
    else if (!timerSet) setTimer();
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
    if (rows.length > room) {
      dropped += rows.length - room;
      app.metrics?.droppedCounter.inc({ reason: "buffer" }, rows.length - room);
    }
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
