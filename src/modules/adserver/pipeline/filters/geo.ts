import type { BidFilter } from "../pipeline.js";

/** Items targeted at this geo plus the untargeted ones; no geo (or an empty one) keeps all. */
export const geoFilter: BidFilter<{ geo?: string[] | null }> = {
  name: "geo",
  accepts: (item, ctx) => !ctx.geo || !item.geo?.length || item.geo.includes(ctx.geo),
};
