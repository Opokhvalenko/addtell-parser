import type { FastifyInstance } from "fastify";
import { OBJECT_ID } from "../../../utils/object-id.js";
import { getAdMarkup, getCreativeSize } from "./bid-response.js";

export type OwnAdPreview = { html: string; w: number; h: number };

/**
 * The markup and size `/api/bid` would send for an own HTML ad, without a bid: nothing is counted
 * and nothing is written. `null` when the id is malformed, unknown or another owner's, or when the
 * ad has no HTML: callers answer one 404 for all.
 */
export async function ownAdPreview(
  app: FastifyInstance,
  ownerId: string,
  id: string,
): Promise<OwnAdPreview | null> {
  if (!OBJECT_ID.test(id)) return null;
  const lineItem = await app.prisma.lineItem.findFirst({
    where: { id, ownerId },
    select: { sizes: true, creativeId: true },
  });
  if (!lineItem) return null;
  // Not through the relation: it is required, so an ad whose creative is gone would be a 500
  const creative = await app.prisma.creative.findFirst({
    where: { id: lineItem.creativeId, ownerId },
    select: { html: true, width: true, height: true },
  });
  if (!creative?.html) return null;
  const { w, h } = getCreativeSize({ sizes: lineItem.sizes, creative });
  return { html: getAdMarkup({ creative }, w, h), w, h };
}
