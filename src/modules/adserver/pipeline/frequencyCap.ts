import type { FastifyInstance } from "fastify";
import type { BidFilter } from "./pipeline.js";

type CappedLineItem = { frequencyPerDay: number | null | undefined };

/**
 * Whether a line item has a frequency cap. Only then are its impressions read (below), so only
 * then is one stored: the same test for the reader and the writer.
 */
export function isCapped(li: CappedLineItem): boolean {
  return (li.frequencyPerDay ?? 0) > 0;
}

async function passFrequencyCap(
  app: FastifyInstance,
  uid: string,
  li: CappedLineItem & { id: string },
) {
  if (!isCapped(li)) return true;
  const hours = app.config.FREQUENCY_WINDOW_HOURS;
  const since = new Date(Date.now() - hours * 3600 * 1000);
  const limit = li.frequencyPerDay ?? 0;
  const used = await app.prisma.impression.count({
    where: { uid, lineItemId: li.id, at: { gte: since } },
  });
  return used < limit;
}

/** The cap as the pipeline's last filter. */
export function frequencyCapFilter(
  app: FastifyInstance,
): BidFilter<CappedLineItem & { id: string }> {
  return {
    name: "frequencyCap",
    accepts: (item, ctx) => passFrequencyCap(app, ctx.uid, item),
  };
}
