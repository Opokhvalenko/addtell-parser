import type { FastifyInstance } from "fastify";
import { publicOwnerEmails } from "../../../config/accounts.js";
import { filterActive } from "../pipeline/filters/active.js";
import { filterAdType } from "../pipeline/filters/adType.js";
import { filterFloor } from "../pipeline/filters/floor.js";
import { filterGeo } from "../pipeline/filters/geo.js";
import { filterSize } from "../pipeline/filters/size.js";
import { passFrequencyCap } from "../pipeline/frequencyCap.js";
import { lineItemRepo } from "../repo/lineItemRepo.js";
import type { BidQuery } from "../types.js";

type Candidate = Awaited<ReturnType<ReturnType<typeof lineItemRepo>["findCandidates"]>>[number];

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

export async function pickLineItem(app: FastifyInstance, query: BidQuery) {
  const ownerIds = await servedOwnerIds(app, query.viewerId);
  if (ownerIds.length === 0) return null;
  const liRepo = lineItemRepo(app);
  const all = await liRepo.findCandidates({
    size: query.size,
    adType: query.type ?? "banner",
    ownerIds,
  });
  let items: Candidate[] = all.slice();
  items = filterActive(items);
  items = filterAdType(items, query.type ?? "banner");
  items = filterSize(items, query.size);
  items = filterGeo(items, query.geo?.toUpperCase());
  items = filterFloor(items, query.floorCpm);
  const uid = query.uid ?? "anon";
  for (const li of items) {
    if (await passFrequencyCap(app, uid, li)) return li;
  }
  return null;
}
