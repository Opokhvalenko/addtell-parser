import type { Prisma } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { OBJECT_ID } from "../../../utils/object-id.js";
import { type CreativePreview, previewOf } from "../creative-preview.js";

/** An owner has at most MAX_LINE_ITEMS_PER_USER (≤ 1000); the list is one page. */
const LIST_LIMIT = 1000;

const OWN_FIELDS = {
  id: true,
  name: true,
  sizes: true,
  adType: true,
  geo: true,
  minCpm: true,
  maxCpm: true,
  frequencyPerDay: true,
  active: true,
  creativeId: true,
  createdAt: true,
} as const;

type OwnLineItemRow = Prisma.LineItemGetPayload<{ select: typeof OWN_FIELDS }>;
export type OwnLineItemView = OwnLineItemRow & { preview: CreativePreview };

/**
 * Adds each item's creative preview. Creatives are read by id in a second query, not through
 * the relation: `creative` is required, so one item whose creative is gone would make Prisma
 * fail the whole list. The owner filter keeps another account's creative out even then.
 */
async function withPreviews(
  app: FastifyInstance,
  ownerId: string,
  rows: OwnLineItemRow[],
): Promise<OwnLineItemView[]> {
  const ids = [...new Set(rows.map((row) => row.creativeId))];
  const creatives = ids.length
    ? await app.prisma.creative.findMany({
        where: { id: { in: ids }, ownerId },
        select: { id: true, url: true, mime: true },
      })
    : [];
  const byId = new Map(creatives.map((creative) => [creative.id, creative]));
  return rows.map((row) => ({ ...row, preview: previewOf(byId.get(row.creativeId) ?? null) }));
}

export async function listOwnLineItems(
  app: FastifyInstance,
  ownerId: string,
): Promise<OwnLineItemView[]> {
  const rows = await app.prisma.lineItem.findMany({
    where: { ownerId },
    select: OWN_FIELDS,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: LIST_LIMIT,
  });
  return withPreviews(app, ownerId, rows);
}

/** `null` when the id is malformed, unknown or another owner's: callers answer one 404 for all. */
export async function setLineItemActive(
  app: FastifyInstance,
  ownerId: string,
  id: string,
  active: boolean,
): Promise<OwnLineItemView | null> {
  if (!OBJECT_ID.test(id)) return null;
  // The owner is part of the filter, so another owner's id changes nothing
  const { count } = await app.prisma.lineItem.updateMany({
    where: { id, ownerId },
    data: { active },
  });
  if (count === 0) return null;
  const row = await app.prisma.lineItem.findFirst({ where: { id, ownerId }, select: OWN_FIELDS });
  if (!row) return null;
  const [item] = await withPreviews(app, ownerId, [row]);
  return item ?? null;
}

/**
 * Deletes an own line item and its creative when nothing else uses it; false when not found.
 * `keepCreativeId`: a creative the caller is about to reuse, kept even if this was its last user.
 */
export async function deleteOwnLineItem(
  app: FastifyInstance,
  ownerId: string,
  id: string,
  keepCreativeId?: string,
): Promise<boolean> {
  if (!OBJECT_ID.test(id)) return false;
  const item = await app.prisma.lineItem.findFirst({
    where: { id, ownerId },
    select: { creativeId: true },
  });
  if (!item) return false;
  // deleteMany, not delete: a parallel delete of the same item gives 404 here instead of a 500
  const { count } = await app.prisma.lineItem.deleteMany({ where: { id, ownerId } });
  if (count === 0) return false;
  if (item.creativeId !== keepCreativeId) {
    await deleteCreativeIfUnused(app, ownerId, item.creativeId);
  }
  return true;
}

/**
 * Removes an own creative that no line item refers to any more. Its stored image goes with it:
 * the relation is `onDelete: Cascade`, which Prisma applies in the same transaction.
 */
export async function deleteCreativeIfUnused(
  app: FastifyInstance,
  ownerId: string,
  creativeId: string,
): Promise<void> {
  const inUse = await app.prisma.lineItem.count({ where: { creativeId } });
  if (inUse > 0) return;
  await app.prisma.creative.deleteMany({ where: { id: creativeId, ownerId } });
}
