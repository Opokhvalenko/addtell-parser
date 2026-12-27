import type { FastifyInstance } from "fastify";
import { countCollection } from "../../../utils/mongo-count.js";
import { FREQUENCY_COUNTER_COLLECTION } from "../../../utils/mongo-ttl.js";
import { createThrottledCountLog } from "../../../utils/throttled-log.js";
import { type BudgetSkipReason, createWriteBudget } from "../../../utils/write-budget.js";
import { frequencyCounterRepo } from "../repo/frequencyCounterRepo.js";
import type { BidFilter } from "./pipeline.js";

type CappedLineItem = { id: string; frequencyPerDay: number | null | undefined };

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/**
 * The fixed window `nowMs` falls in: windows of `hours` counted from the Unix epoch, so 24 h is
 * a UTC day. `endsAt` is when its counters expire.
 */
export function capWindow(nowMs: number, hours: number): { index: number; endsAt: Date } {
  const size = hours * HOUR_MS;
  const index = Math.floor(nowMs / size);
  return { index, endsAt: new Date((index + 1) * size) };
}

/**
 * The frequency cap as the pipeline's last filter: one counter document per visitor, line item
 * and window, raised only while it is below the cap, in one atomic update. Parallel bids of one
 * visitor cannot all pass the cap. The write budget guards only new counters (the only thing
 * that grows the collection): beyond it the ad is served uncounted. Parallel first bids of one
 * visitor each take a unit of the budget, though only one creates the counter, and those the
 * budget refuses are served uncounted. A failed read or write serves the ad uncounted too (fail
 * open, like a failed count before).
 */
export function frequencyCapFilter(app: FastifyInstance): BidFilter<CappedLineItem> {
  const counters = frequencyCounterRepo(app);
  // One budget for every visitor: an anonymous bid must not grow the collection without a bound
  const budget = createWriteBudget({
    perMinute: app.config.IMPRESSION_GLOBAL_PER_MINUTE,
    maxStored: app.config.IMPRESSION_MAX_STORED,
    countStored: () => countCollection(app.prisma, FREQUENCY_COUNTER_COLLECTION),
    onCountError: (err) =>
      app.log.error({ err }, "adserver: could not count frequency counters, none created"),
  });
  const logSkipped = createThrottledCountLog<BudgetSkipReason>({
    log: app.log,
    message: "adserver: impressions served but not counted",
    field: "skipped",
  });
  let errorLoggedAt = Number.NEGATIVE_INFINITY;

  const skip = (reason: BudgetSkipReason | "error") => {
    // Read at request time: the metrics plugin registers after the ad server
    app.metrics?.impressionSkipCounter.inc({ reason });
  };
  const failed = (err: unknown) => {
    skip("error");
    const now = Date.now();
    if (now - errorLoggedAt < MINUTE_MS) return;
    errorLoggedAt = now;
    app.log.error({ err }, "adserver: frequency counter failed, ad served uncounted");
  };

  /** No counter yet: create it within the budget; beyond the budget the ad is served uncounted. */
  const countNew = async (id: string, cap: number, endsAt: Date): Promise<boolean> => {
    const { accepted, reason } = await budget.take(1);
    if (accepted !== 1) {
      if (reason) {
        skip(reason);
        logSkipped(reason, 1);
      }
      return true;
    }
    const created = await counters.raise(id, cap, endsAt);
    if (created !== "duplicate") return created === "counted";
    // A parallel bid created it first: it now exists, so one more conditional raise decides
    return (await counters.raise(id, cap)) === "counted";
  };

  async function passes(uid: string, item: CappedLineItem): Promise<boolean> {
    const cap = item.frequencyPerDay ?? 0;
    if (cap <= 0) return true;
    const { index, endsAt } = capWindow(Date.now(), app.config.FREQUENCY_WINDOW_HOURS);
    const id = `${uid}:${item.id}:${index}`;
    try {
      if ((await counters.raise(id, cap)) === "counted") return true;
      // Not raised: at the cap, or no counter yet when the raise ran
      const n = await counters.read(id);
      if (n === null) return await countNew(id, cap, endsAt);
      if (n >= cap) return false;
      // A parallel first bid created the counter after the raise: below the cap, raise once more
      return (await counters.raise(id, cap)) === "counted";
    } catch (err) {
      failed(err);
      return true;
    }
  }

  return { name: "frequencyCap", accepts: (item, ctx) => passes(ctx.uid, item) };
}
