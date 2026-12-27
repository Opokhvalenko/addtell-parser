/**
 * The stats keys, the request type and the event constants: a leaf module, so the SQL and Mongo
 * builders read them without importing the store that imports those builders.
 */
export const GROUP_KEYS = ["day", "hour", "event", "adapter", "creativeId", "cpm"] as const;
export const METRIC_KEYS = ["count", "wins", "bids", "cpmAvg"] as const;
export type GroupKey = (typeof GROUP_KEYS)[number];
export type MetricKey = (typeof METRIC_KEYS)[number];

export type StatsRequest = {
  from: Date;
  /** Exclusive: the start of the day after the last requested day. */
  toExclusive: Date;
  groupBy: GroupKey[];
  metrics: MetricKey[];
  limit: number;
  /** Only these event names; omitted = all. */
  events?: readonly string[];
  adapter?: string;
  creativeId?: string;
  /** Inclusive bounds on the CPM rounded to cents, the value of the `cpm` slice. */
  cpmMin?: number;
  cpmMax?: number;
  /**
   * Paged mode: the 1-based page of `limit` rows, each row also carrying the total columns.
   * Omitted = the old mode: the first `limit` rows only.
   */
  page?: number;
};

/** Columns every row carries in paged mode: totals over all matching rows, not the page. */
export const TOTAL_COLUMNS = {
  rows: "total_rows",
  count: "total_count",
  wins: "total_wins",
  bids: "total_bids",
  cpmSum: "total_cpm_sum",
} as const;

export const WIN_EVENTS = ["bidWon", "win"] as const;
/** A Prebid bid: the event the frontend relays for each bid an adapter returned. */
export const BID_RESPONSE_EVENT = "bidResponse";
/**
 * `adapter` of the AdTell ad server's own ads (adtell-react-app `modules/ownAdServer.js`). They come
 * from `/api/bid`, outside Prebid, so they never send a `bidResponse`: their win is their bid.
 */
export const OWN_AD_SERVER_ADAPTER = "adtell";
