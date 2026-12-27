import type { BidFilter } from "../pipeline.js";

/**
 * An untargeted item passes for every visitor; a targeted one only when the visitor's country is
 * listed. `unknown` is never listed (stored codes are two letters), so it gets untargeted items only.
 */
export const geoFilter: BidFilter<{ geo?: string[] | null }> = {
  name: "geo",
  accepts: (item, ctx) => !item.geo?.length || item.geo.includes(ctx.country),
};
