/** What the filters know about the bid request. */
export type BidContext = {
  adType: string;
  size: string;
  /** The visitor's upper-case country code, or `unknown` (see `visitor-country.ts`). */
  country: string;
  floorCpm?: number | undefined;
  /** The visitor the frequency cap counts for. */
  uid: string;
};

/** One rule of the bid: refuses one item, never reorders. */
export type BidFilter<T> = {
  name: string;
  accepts: (item: T, ctx: BidContext) => boolean | Promise<boolean>;
};

export type BidPipeline<T> = {
  registerFilter: (filter: BidFilter<T>) => void;
  /** The registered filters' names, in their order. */
  names: () => string[];
  /** The first item every filter accepts, in the items' order; `null` when none. */
  pick: (items: readonly T[], ctx: BidContext) => Promise<T | null>;
};

/**
 * Filters run per item in the order they were registered and stop at the first refusal, so the
 * last one (the frequency cap) runs only for items every other filter accepts.
 */
export function createBidPipeline<T>(): BidPipeline<T> {
  const filters: BidFilter<T>[] = [];

  async function acceptsAll(item: T, ctx: BidContext): Promise<boolean> {
    for (const filter of filters) {
      if (!(await filter.accepts(item, ctx))) return false;
    }
    return true;
  }

  return {
    registerFilter(filter) {
      filters.push(filter);
    },
    names() {
      return filters.map((filter) => filter.name);
    },
    async pick(items, ctx) {
      for (const item of items) {
        if (await acceptsAll(item, ctx)) return item;
      }
      return null;
    },
  };
}
