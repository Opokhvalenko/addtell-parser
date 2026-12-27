import { resolveCpm } from "../../service/bid-response.js";
import type { BidFilter } from "../pipeline.js";

/** Passes when there is no floor or the bid price (the cpm the bid answers) reaches it. */
export const floorFilter: BidFilter<{ minCpm: number | null; maxCpm: number | null }> = {
  name: "floor",
  accepts: (item, ctx) => {
    const floor = ctx.floorCpm;
    if (floor == null) return true;
    return resolveCpm(item) >= floor;
  },
};
