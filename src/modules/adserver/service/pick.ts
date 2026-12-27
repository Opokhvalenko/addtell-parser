import type { FastifyInstance } from "fastify";
import { publicOwnerEmails } from "../../../config/accounts.js";
import type { BidCandidate } from "../pipeline/index.js";
import type { BidPipeline } from "../pipeline/pipeline.js";
import { lineItemRepo } from "../repo/lineItemRepo.js";
import type { BidQuery } from "../types.js";

/**
 * Whose line items this visitor may see: the operator accounts (published demo ads) for
 * everyone, plus the visitor's own. A new account's ads are a preview for that account only,
 * so nobody can put content in front of every visitor by signing up.
 */
async function servedOwnerIds(app: FastifyInstance, viewerId?: string): Promise<string[]> {
  const emails = publicOwnerEmails(app.config);
  const ids: string[] = [];
  if (emails.length > 0) {
    const operators = await app.prisma.user.findMany({
      where: { email: { in: emails } },
      select: { id: true },
    });
    ids.push(...operators.map((user) => user.id));
  }
  if (viewerId) ids.push(viewerId);
  return ids;
}

/** The line item this bid serves: the candidates in the repo's order, through the pipeline. */
export async function pickLineItem(
  app: FastifyInstance,
  pipeline: BidPipeline<BidCandidate>,
  query: BidQuery,
) {
  const ownerIds = await servedOwnerIds(app, query.viewerId);
  if (ownerIds.length === 0) return null;
  const adType = query.type ?? "banner";
  const candidates = await lineItemRepo(app).findCandidates({
    size: query.size,
    adType,
    ownerIds,
  });
  return pipeline.pick(candidates, {
    adType,
    size: query.size,
    geo: query.geo?.toUpperCase(),
    floorCpm: query.floorCpm,
    uid: query.uid ?? "anon",
  });
}
