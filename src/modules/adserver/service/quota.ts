import type { FastifyInstance } from "fastify";
import { countCollection } from "../../../utils/mongo-count.js";
import { findDemoUser } from "../../auth/service.js";
import { deleteCreativeIfUnused, deleteOwnLineItem } from "./manage.js";

/** The MongoDB collections of the Prisma models `Creative` and `CreativeImage`. */
const STORED_COLLECTIONS = ["Creative", "CreativeImage"] as const;

/**
 * Per-account caps on stored ads. Count-then-create is not atomic: parallel requests from one
 * account can each pass the count, so the cap is soft by at most the number of requests in
 * flight (the create routes have their own per-address rate limit, which bounds that).
 *
 * The shared demo account is used by every visitor, so a hard cap would lock the demo for
 * everyone once it fills up; for that account the oldest ads make room instead.
 */

async function isDemoOwner(app: FastifyInstance, ownerId: string): Promise<boolean> {
  const demo = await findDemoUser(app);
  return demo?.id === ownerId;
}

function limitReached(app: FastifyInstance, cap: number, what: string): Error {
  return app.httpErrors.conflict(
    `Limit reached: at most ${cap} ${what} per account. Delete one to add another.`,
  );
}

/** The form makes an ad and a creative at every submit, so the lower cap is the one users hit. */
export function ownAdLimit(app: FastifyInstance): number {
  return Math.min(app.config.MAX_LINE_ITEMS_PER_USER, app.config.MAX_CREATIVES_PER_USER);
}

/** `keepCreativeId`: the creative the new line item reuses; pruning must not delete it. */
export async function makeRoomForLineItem(
  app: FastifyInstance,
  ownerId: string,
  keepCreativeId?: string,
): Promise<void> {
  const cap = app.config.MAX_LINE_ITEMS_PER_USER;
  const count = await app.prisma.lineItem.count({ where: { ownerId } });
  if (count < cap) return;
  if (!(await isDemoOwner(app, ownerId))) throw limitReached(app, cap, "line items");

  const oldest = await app.prisma.lineItem.findMany({
    where: { ownerId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: count - cap + 1,
    select: { id: true },
  });
  for (const { id } of oldest) await deleteOwnLineItem(app, ownerId, id, keepCreativeId);
}

export async function makeRoomForCreative(app: FastifyInstance, ownerId: string): Promise<void> {
  await makeRoomInAccount(app, ownerId);
  await assertStorageHasRoom(app, ownerId);
}

/**
 * Accounts are free to open, so the cap per account does not bound the database. The demo account
 * is let through: its own cap bounds it, and its sample ads must come back at every sign-in.
 * A failed count refuses the creative.
 */
async function assertStorageHasRoom(app: FastifyInstance, ownerId: string): Promise<void> {
  const cap = app.config.MAX_STORED_CREATIVES;
  // Both: rows deleted by hand in the database leave their pictures (the cascade is Prisma's)
  const counts = await Promise.all(
    STORED_COLLECTIONS.map((name) => countCollection(app.prisma, name)),
  );
  const count = Math.max(...counts);
  if (count < cap || (await isDemoOwner(app, ownerId))) return;
  // 503, not 409: the form reads a 409 as "your own limit is reached"
  throw app.httpErrors.serviceUnavailable(`Ad storage is full: ${count} of ${cap} creatives`);
}

async function makeRoomInAccount(app: FastifyInstance, ownerId: string): Promise<void> {
  const cap = app.config.MAX_CREATIVES_PER_USER;
  const count = await app.prisma.creative.count({ where: { ownerId } });
  if (count < cap) return;
  if (!(await isDemoOwner(app, ownerId))) throw limitReached(app, cap, "creatives");

  // Creatives no ad shows go first, then the oldest ads together with their creatives
  const used = await app.prisma.lineItem.findMany({
    where: { ownerId },
    select: { creativeId: true },
  });
  const unused = await app.prisma.creative.findMany({
    where: { ownerId, id: { notIn: used.map((li) => li.creativeId) } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: count - cap + 1,
    select: { id: true },
  });
  for (const { id } of unused) await deleteCreativeIfUnused(app, ownerId, id);

  // Each pass deletes one ad, so this ends when the account has none left
  while ((await app.prisma.creative.count({ where: { ownerId } })) >= cap) {
    const oldest = await app.prisma.lineItem.findFirst({
      where: { ownerId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true },
    });
    if (!oldest) throw limitReached(app, cap, "creatives");
    await deleteOwnLineItem(app, ownerId, oldest.id);
  }
}
