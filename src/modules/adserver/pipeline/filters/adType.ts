import type { BidFilter } from "../pipeline.js";

export const adTypeFilter: BidFilter<{ adType: string }> = {
  name: "adType",
  accepts: (item, ctx) => item.adType === ctx.adType,
};
