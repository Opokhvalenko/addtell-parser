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
  const operators =
    emails.length === 0
      ? []
      : await app.prisma.user.findMany({ where: { email: { in: emails } }, select: { id: true } });
  const ids = operators.map((user) => user.id);
  if (viewerId) ids.push(viewerId);
  return ids;
}

export async function pickLineItem(app: FastifyInstance, q: BidQuery) {
  const ownerIds = await servedOwnerIds(app, q.viewerId);
  if (ownerIds.length === 0) return null;
  const liRepo = lineItemRepo(app);
  const all = await liRepo.findCandidates({
    size: q.size,
    adType: q.type ?? "banner",
    ownerIds,
  });
  let items: Candidate[] = all.slice();
  items = filterActive(items);
  items = filterAdType(items, q.type ?? "banner");
  items = filterSize(items, q.size);
  items = q.geo ? filterGeo(items, q.geo.toUpperCase()) : items;
  items = filterFloor(items, q.floorCpm);
  const uid = q.uid ?? "anon";
  for (const li of items) {
    if (await passFrequencyCap(app, uid, li)) return li;
  }
  return null;
}
