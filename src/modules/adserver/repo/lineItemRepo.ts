import type { FastifyInstance } from "fastify";
import { isServableCreative } from "../creative.js";

/**
 * Line items one bid may choose from: no more than this, highest price first. Geo, floor and
 * frequency cap are applied after this cut (by the bid pipeline), so with many eligible items a
 * cheaper matching one can be missed; with 20 items per account and a few operators it never binds.
 */
const CANDIDATE_LIMIT = 50;

export function lineItemRepo(app: FastifyInstance) {
  return {
    /**
     * Active line items of the given owners only (no owners: nothing to serve), each with its
     * creative. MongoDB has no foreign keys: a delete racing a create can leave a line item whose
     * creative is gone. Such an item is skipped; Prisma's `include` would throw (a 500 per bid).
     * Items whose creative cannot be shown (an image from the old disk) are skipped too, before
     * the pick, so they never hide a valid ad of the same size.
     */
    findCandidates: async (opts: { size: string; adType: string; ownerIds: readonly string[] }) => {
      const items = await app.prisma.lineItem.findMany({
        where: {
          ownerId: { in: [...opts.ownerIds] },
          active: true,
          adType: opts.adType,
          sizes: { has: opts.size },
        },
        orderBy: [{ maxCpm: "desc" }, { createdAt: "desc" }, { id: "desc" }],
        take: CANDIDATE_LIMIT,
      });
      if (items.length === 0) return [];
      const creatives = await app.prisma.creative.findMany({
        where: { id: { in: [...new Set(items.map((item) => item.creativeId))] } },
      });
      const byId = new Map(creatives.map((creative) => [creative.id, creative]));
      return items.flatMap((item) => {
        const creative = byId.get(item.creativeId);
        if (!creative || !isServableCreative(creative)) return [];
        return [{ ...item, creative }];
      });
    },
  };
}
