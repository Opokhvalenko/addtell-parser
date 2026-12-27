import type { BidFilter } from "../pipeline.js";

export const floorFilter: BidFilter<{ minCpm: number | null; maxCpm: number | null }> = {
  name: "floor",
  accepts: (item, ctx) => {
    const floor = ctx.floorCpm;
    if (floor == null) return true;
    return (item.minCpm ?? 0) <= floor && (item.maxCpm ?? Infinity) >= floor;
  },
};
