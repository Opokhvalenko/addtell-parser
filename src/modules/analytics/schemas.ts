import { GROUP_KEYS, METRIC_KEYS } from "./stats-keys.js";

/**
 * Ingest and stats contracts. The ingest endpoint is public (publisher pages call it without a
 * session), so every field is typed and bounded: what is not described here is stripped, and
 * a request outside these limits is a 400 instead of something stored or kept in memory.
 */

/** = the frontend's batch size (`BATCH_MAX` in adtell-react-app `modules/analytics.module.js`). */
export const MAX_EVENTS_PER_REQUEST = 50;
/** The FE keeps a request under 32 KB (`SOFT_PAYLOAD_LIMIT`); a beacon cannot exceed 64 KB. */
export const EVENTS_BODY_LIMIT_BYTES = 64 * 1024;
export const MAX_CPM = 1000;
export const MAX_STATS_RANGE_DAYS = 90;
/** An event name: a letter, then letters, digits or `_.:-`, at most 64 characters. */
const EVENT_NAME = "^[A-Za-z][A-Za-z0-9_.:-]{0,63}$";
/** The public audience summary covers this many days, today (UTC) included. */
export const SUMMARY_WINDOW_DAYS = 7;

/**
 * The only event names that are stored: `pageLoad`, `adModuleLoad` (the ad module finished
 * loading) and the Prebid events the frontend relays (`PREBID_EVENTS` in adtell-react-app
 * `modules/analytics.module.js`). Other names that match the wire pattern are dropped, not
 * rejected: the frontend counts a 400 as sent and would lose the whole batch with it.
 */
export const ANALYTICS_EVENTS = [
  "pageLoad",
  "auctionInit",
  "auctionEnd",
  "bidRequested",
  "bidResponse",
  "noBid",
  "bidderDone",
  "bidderError",
  "bidTimeout",
  "setTargeting",
  "bidWon",
  "adRenderSucceeded",
  "adRenderFailed",
  // the frontend's ad module (Prebid and the own ad server code) finished loading on a page
  "adModuleLoad",
] as const;

/**
 * UTF-8 byte budgets of what is stored (the wire limits below stay as the frontend cuts). Bytes,
 * not characters: one character can take 4 bytes, and these budgets bound the size of a stored
 * row, which bounds the collection together with `ANALYTICS_MAX_STORED_EVENTS`.
 */
export const STORED_BYTES = {
  url: 512,
  adUnitCode: 128,
  creativeId: 128,
  id: 64,
  domain: 100,
} as const;
export const STORED_ADOMAINS = 3;

const COUNT = { type: "integer", minimum: 0 } as const;

/** Exactly these six fields; anything else is never sent on this public route. */
export const SummaryResponseSchema = {
  type: "object",
  required: ["from", "to", "pageViews", "auctions", "bids", "wins"],
  additionalProperties: false,
  properties: {
    from: { type: "string" },
    to: { type: "string" },
    pageViews: COUNT,
    auctions: COUNT,
    bids: COUNT,
    wins: COUNT,
  },
} as const;

const text = (maxLength: number) => ({ type: ["string", "null"], maxLength }) as const;

export const AnalyticsEventSchema = {
  type: "object",
  required: ["event"],
  additionalProperties: false,
  properties: {
    event: { type: "string", pattern: EVENT_NAME },
    adapter: text(64),
    adUnitCode: text(128),
    bidder: text(64),
    creativeId: { type: ["string", "number", "null"], maxLength: 128 },
    cpm: { type: ["number", "null"], minimum: 0, maximum: MAX_CPM },
    cur: { type: ["string", "null"], pattern: "^[A-Z]{3}$" },
    uid: text(64),
    sid: text(64),
    page: text(2048),
    ref: text(2048),
    adomain: { type: "array", maxItems: 10, items: { type: "string", maxLength: 253 } },
  },
} as const;

export const EventsBodySchema = {
  type: "array",
  minItems: 1,
  maxItems: MAX_EVENTS_PER_REQUEST,
  items: AnalyticsEventSchema,
} as const;

const DATE = "^\\d{4}-\\d{2}-\\d{2}$";

const cpmBound = { type: "number", minimum: 0, maximum: MAX_CPM } as const;
/**
 * Number filters a blank value must not reach: Ajv reads `" "` (also `+` in a query) as 0, so
 * `cpmMax=+` would filter on 0 instead of being refused.
 */
export const STATS_NUMBER_FILTERS = ["cpmMin", "cpmMax"] as const;

/** Keys of both stats routes. No `default` on the numbers: the parser picks the mode first. */
const STATS_BASE_PROPERTIES = {
  from: { type: "string", pattern: DATE },
  to: { type: "string", pattern: DATE },
  groupBy: {
    type: "string",
    maxLength: 64,
    description: `Comma-separated, any of: ${GROUP_KEYS.join(", ")}. Default: day`,
  },
  metrics: {
    type: "string",
    maxLength: 64,
    description: `Comma-separated, any of: ${METRIC_KEYS.join(", ")}. Default: count`,
  },
  limit: {
    type: "integer",
    minimum: 1,
    maximum: 1000,
    description: "Rows of the old (unpaged) answer. Default: 100. Not with page or pageSize",
  },
  event: { type: "string", pattern: EVENT_NAME, description: "Only this event name" },
  adapter: { type: "string", minLength: 1, maxLength: 64, description: "Only this adapter" },
  creativeId: {
    type: "string",
    minLength: 1,
    maxLength: 128,
    description: "Only this creative id",
  },
  cpmMin: { ...cpmBound, description: "CPM rounded to cents at least this" },
  cpmMax: { ...cpmBound, description: "CPM rounded to cents at most this" },
} as const;

export const StatsQuerySchema = {
  type: "object",
  required: ["from", "to"],
  additionalProperties: false,
  properties: {
    ...STATS_BASE_PROPERTIES,
    page: {
      type: "integer",
      minimum: 1,
      maximum: 10_000,
      description: "Paged answer: page number. Default: 1",
    },
    pageSize: {
      type: "integer",
      minimum: 1,
      maximum: 1000,
      description: "Paged answer: rows per page. Default: 100",
    },
  },
} as const;

/** The stats filters plus the file format (`csv` the only one today); no paging keys. */
export const StatsExportQuerySchema = {
  type: "object",
  required: ["from", "to"],
  additionalProperties: false,
  properties: {
    ...STATS_BASE_PROPERTIES,
    format: { type: "string", enum: ["csv"], default: "csv" },
  },
} as const;

export type IncomingEvent = {
  event: string;
  adapter?: string | null;
  adUnitCode?: string | null;
  bidder?: string | null;
  creativeId?: string | number | null;
  cpm?: number | null;
  cur?: string | null;
  uid?: string | null;
  sid?: string | null;
  page?: string | null;
  ref?: string | null;
  adomain?: string[];
};

type StatsFilterString = {
  from: string;
  to: string;
  groupBy?: string;
  metrics?: string;
  limit?: number;
  event?: string;
  adapter?: string;
  creativeId?: string;
  cpmMin?: number;
  cpmMax?: number;
};

export type StatsQueryString = StatsFilterString & { page?: number; pageSize?: number };

export type StatsExportQueryString = StatsFilterString & { format?: "csv" };
