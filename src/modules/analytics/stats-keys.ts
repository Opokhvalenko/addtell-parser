/**
 * The stats keys, the request type and the event constants: a leaf module, so the SQL and Mongo
 * builders read them without importing the store that imports those builders.
 */
export const GROUP_KEYS = ["day", "event", "adapter"] as const;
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
};

export const WIN_EVENTS = ["bidWon", "win"] as const;
/** A Prebid bid: the event the frontend relays for each bid an adapter returned. */
export const BID_RESPONSE_EVENT = "bidResponse";
/**
 * `adapter` of the AdTell ad server's own ads (adtell-react-app `modules/ownAdServer.js`). They come
 * from `/api/bid`, outside Prebid, so they never send a `bidResponse`: their win is their bid.
 */
export const OWN_AD_SERVER_ADAPTER = "adtell";
