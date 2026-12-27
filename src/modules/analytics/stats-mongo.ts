import type { Prisma } from "@prisma/client";
import {
  BID_RESPONSE_EVENT,
  type GroupKey,
  type MetricKey,
  OWN_AD_SERVER_ADAPTER,
  type StatsRequest,
  WIN_EVENTS,
} from "./stats-keys.js";

/** The MongoDB aggregation of one stats request (the Mongo store's read). */
export function mongoStatsPipeline(q: StatsRequest): Prisma.InputJsonValue[] {
  const isWin: Prisma.InputJsonValue = { $in: ["$event", [...WIN_EVENTS]] };
  const isBid: Prisma.InputJsonValue = {
    $or: [
      { $eq: ["$event", BID_RESPONSE_EVENT] },
      { $and: [isWin, { $eq: ["$adapter", OWN_AD_SERVER_ADAPTER] }] },
    ],
  };
  const groupFields: Record<GroupKey, Prisma.InputJsonValue> = {
    day: { $dateToString: { format: "%Y-%m-%d", date: "$ts" } },
    event: "$event",
    adapter: "$adapter",
  };
  const metricFields: Record<MetricKey, Prisma.InputJsonValue> = {
    count: { $sum: 1 },
    wins: { $sum: { $cond: [isWin, 1, 0] } },
    bids: { $sum: { $cond: [isBid, 1, 0] } },
    // $avg skips nulls: only winning bids count towards the average CPM
    cpmAvg: { $avg: { $cond: [isWin, "$cpm", null] } },
  };

  const id = Object.fromEntries(q.groupBy.map((g) => [g, groupFields[g]]));
  const metrics = Object.fromEntries(q.metrics.map((m) => [m, metricFields[m]]));
  const project: Prisma.InputJsonObject = Object.fromEntries([
    ["_id", 0],
    ...q.groupBy.map((g) => [g, `$_id.${g}`]),
    ...q.metrics.map((m) => [m, 1]),
  ]);

  return [
    {
      $match: {
        ts: {
          $gte: { $date: q.from.toISOString() },
          $lt: { $date: q.toExclusive.toISOString() },
        },
        ...(q.events ? { event: { $in: [...q.events] } } : {}),
      },
    },
    { $group: { _id: id, ...metrics } },
    { $project: project },
    { $sort: Object.fromEntries(q.groupBy.map((g) => [g, 1])) },
    { $limit: q.limit },
  ];
}
