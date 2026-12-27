import type { BidFilter } from "../pipeline.js";

export const sizeFilter: BidFilter<{ sizes: string[] }> = {
  name: "size",
  accepts: (item, ctx) => Array.isArray(item.sizes) && item.sizes.includes(ctx.size),
};
