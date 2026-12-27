import type { Prisma } from "@prisma/client";
import {
  BID_RESPONSE_EVENT,
  type GroupKey,
  type MetricKey,
  OWN_AD_SERVER_ADAPTER,
  type StatsRequest,
  TOTAL_COLUMNS,
  WIN_EVENTS,
} from "./stats-keys.js";

type InnerMetric = MetricKey | "cpmSum";

const IS_WIN: Prisma.InputJsonValue = { $in: ["$event", [...WIN_EVENTS]] };
const IS_BID: Prisma.InputJsonValue = {
  $or: [
    { $eq: ["$event", BID_RESPONSE_EVENT] },
    { $and: [IS_WIN, { $eq: ["$adapter", OWN_AD_SERVER_ADAPTER] }] },
  ],
};
/** Cents, rounded half up: the same arithmetic as the SQL (`$round` rounds half to even). */
const CENTS: Prisma.InputJsonValue = {
  $divide: [{ $floor: { $add: [{ $multiply: ["$cpm", 100] }, 0.5] } }, 100],
};

const GROUP_FIELDS: Record<GroupKey, Prisma.InputJsonValue> = {
  day: { $dateToString: { format: "%Y-%m-%d", date: "$ts" } },
  hour: { $dateToString: { format: "%Y-%m-%dT%H:00Z", date: "$ts" } },
  event: "$event",
  adapter: "$adapter",
  creativeId: "$creativeId",
  cpm: CENTS,
};

const METRIC_FIELDS: Record<InnerMetric, Prisma.InputJsonValue> = {
  count: { $sum: 1 },
  wins: { $sum: { $cond: [IS_WIN, 1, 0] } },
  bids: { $sum: { $cond: [IS_BID, 1, 0] } },
  // $avg skips nulls: only winning bids count towards the average CPM
  cpmAvg: { $avg: { $cond: [IS_WIN, "$cpm", null] } },
  cpmSum: { $sum: { $cond: [IS_WIN, "$cpm", 0] } },
};
const TOTAL_INPUTS: readonly InnerMetric[] = ["count", "wins", "bids", "cpmSum"];

/** Totals over every grouped row (no `sortBy`, no window: the whole result), as in the SQL. */
const TOTALS_STAGE: Prisma.InputJsonValue = {
  $setWindowFields: {
    output: {
      [TOTAL_COLUMNS.rows]: { $count: {} },
      [TOTAL_COLUMNS.count]: { $sum: "$count" },
      [TOTAL_COLUMNS.wins]: { $sum: "$wins" },
      [TOTAL_COLUMNS.bids]: { $sum: "$bids" },
      [TOTAL_COLUMNS.cpmSum]: { $sum: "$cpmSum" },
    },
  },
};

/** The MongoDB aggregation of one stats request (the Mongo store's read). */
export function mongoStatsPipeline(q: StatsRequest): Prisma.InputJsonValue[] {
  const paged = q.page !== undefined;
  const inner: InnerMetric[] = paged ? [...new Set([...q.metrics, ...TOTAL_INPUTS])] : q.metrics;
  const id = Object.fromEntries(q.groupBy.map((g) => [g, GROUP_FIELDS[g]]));
  const metrics = Object.fromEntries(inner.map((m) => [m, METRIC_FIELDS[m]]));
  // Every field computed, so the keys come out in this order: slices, metrics, totals
  const project: Prisma.InputJsonObject = Object.fromEntries([
    ["_id", 0],
    ...q.groupBy.map((g) => [g, `$_id.${g}`]),
    ...q.metrics.map((m) => [m, `$${m}`]),
    ...(paged ? Object.values(TOTAL_COLUMNS).map((t) => [t, `$${t}`]) : []),
  ]);
  const sort = Object.fromEntries(q.groupBy.map((g) => [`_id.${g}`, 1]));

  return [
    { $match: matchOf(q) },
    { $group: { _id: id, ...metrics } },
    ...(paged ? [TOTALS_STAGE] : []),
    { $sort: sort },
    ...(paged ? [{ $skip: ((q.page ?? 1) - 1) * q.limit }] : []),
    { $limit: q.limit },
    { $project: project },
  ];
}

/** The range and the filters; the CPM bounds use the `cpm` slice's rounding. */
function matchOf(q: StatsRequest): Prisma.InputJsonObject {
  const bounds = [
    ...(q.cpmMin === undefined ? [] : [{ $gte: [CENTS, q.cpmMin] }]),
    ...(q.cpmMax === undefined ? [] : [{ $lte: [CENTS, q.cpmMax] }]),
  ];
  return {
    ts: {
      $gte: { $date: q.from.toISOString() },
      $lt: { $date: q.toExclusive.toISOString() },
    },
    ...(q.events ? { event: { $in: [...q.events] } } : {}),
    ...(q.adapter === undefined ? {} : { adapter: { $eq: q.adapter } }),
    ...(q.creativeId === undefined ? {} : { creativeId: { $eq: q.creativeId } }),
    ...(bounds.length ? { $expr: { $and: bounds } } : {}),
  };
}
