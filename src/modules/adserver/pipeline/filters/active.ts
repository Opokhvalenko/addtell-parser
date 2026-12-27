import type { BidFilter } from "../pipeline.js";

/** Refuses a paused item; an item without the flag counts as active. */
export const activeFilter: BidFilter<{ active?: boolean }> = {
  name: "active",
  accepts: (item) => item.active ?? true,
};
