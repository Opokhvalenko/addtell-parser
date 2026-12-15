import type { Prisma } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { SAVED_VIEWS_HARD_MAX } from "../../config/schema.js";
import { isUniqueViolation } from "../../utils/errors.js";
import { OBJECT_ID } from "../../utils/object-id.js";
import { withTimeout } from "../../utils/with-timeout.js";
import { findDemoUser } from "../auth/service.js";
import { evictVisitorViews } from "./demo.js";
import { normalizeName } from "./name.js";
import type { SavedViewBody } from "./schemas.js";

/** Every saved view of one user fits one page: the cap is at most this. */
const LIST_LIMIT = SAVED_VIEWS_HARD_MAX;

export const NAME_TAKEN = "A saved view with this name already exists";

const OWN_FIELDS = {
  id: true,
  name: true,
  groupBy: true,
  metrics: true,
  createdAt: true,
  updatedAt: true,
} as const;

export type OwnSavedView = Prisma.SavedViewGetPayload<{ select: typeof OWN_FIELDS }>;

type ValidInput = { name: string; nameKey: string; groupBy: string[]; metrics: string[] };

function validInput(app: FastifyInstance, body: SavedViewBody): ValidInput {
  const name = normalizeName(body.name);
  if (!name.ok) throw app.httpErrors.badRequest(name.message);
  return { name: name.name, nameKey: name.nameKey, groupBy: body.groupBy, metrics: body.metrics };
}

/** Sequential duplicates; parallel ones are stopped by the unique index (P2002 → same 409). */
async function assertNameFree(
  app: FastifyInstance,
  userId: string,
  nameKey: string,
  exceptId?: string,
): Promise<void> {
  const clash = await app.prisma.savedView.findFirst({
    where: { userId, nameKey, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true },
  });
  if (clash) throw app.httpErrors.conflict(NAME_TAKEN);
}

function limitReached(app: FastifyInstance, cap: number): Error {
  return app.httpErrors.conflict(
    `Limit reached: at most ${cap} saved views per account. Delete one to add another.`,
  );
}

async function isDemoAccount(app: FastifyInstance, userId: string): Promise<boolean> {
  return (await findDemoUser(app))?.id === userId;
}

/** How long a demo save waits for the one before it; past that it goes on (the check still holds). */
export const DEMO_SAVE_WAIT_MS = 5_000;

// Demo saves run one at a time per database client, so a parallel save in this process cannot
// evict a view another save has just stored and answered 201 for. Several instances can still
// interleave: the post-save check keeps the cap, and a lost visitor view only costs the demo.
const demoSaveQueue = new WeakMap<object, Promise<unknown>>();

function oneDemoSaveAtATime<T>(app: FastifyInstance, task: () => Promise<T>): Promise<T> {
  const previous = demoSaveQueue.get(app.prisma) ?? Promise.resolve();
  const turn = withTimeout(previous, DEMO_SAVE_WAIT_MS).catch(() => undefined);
  const result = turn.then(task);
  const settled = result.catch(() => undefined);
  demoSaveQueue.set(app.prisma, settled);
  void settled.then(() => {
    if (demoSaveQueue.get(app.prisma) === settled) demoSaveQueue.delete(app.prisma);
  });
  return result;
}

/**
 * The count before a save. A regular account at the cap gets 409. The shared demo account would
 * fill up for everyone: there the oldest visitor view makes room (never a sample); a demo save
 * that then fails has still made room, which only costs a visitor view.
 */
async function makeRoom(app: FastifyInstance, userId: string, demo: boolean): Promise<void> {
  const cap = app.config.MAX_SAVED_VIEWS_PER_USER;
  const count = await app.prisma.savedView.count({ where: { userId } });
  if (count < cap) return;
  if (!demo) throw limitReached(app, cap);
  if ((await evictVisitorViews(app, userId, count - cap + 1)) === 0) throw limitReached(app, cap);
}

/**
 * Count-then-create is not atomic, so the count is checked again after the save. Over the cap,
 * a regular save gives up its own row. That holds the cap whatever the order of parallel saves
 * (the last row in always sees the full count; `createdAt` and ids are set by Prisma in the app,
 * not by the database, so no order between parallel saves is trusted), at the cost that a rare
 * burst of parallel saves near the cap can all be refused. The demo account evicts its oldest
 * visitor views instead (a parallel sample restore can also push it over); only when too few are
 * left to evict does the save give up its row. `false`: the row must go.
 */
async function fitsUnderCap(
  app: FastifyInstance,
  userId: string,
  id: string,
  demo: boolean,
): Promise<boolean> {
  const over =
    (await app.prisma.savedView.count({ where: { userId } })) - app.config.MAX_SAVED_VIEWS_PER_USER;
  if (over <= 0) return true;
  return demo && (await evictVisitorViews(app, userId, over, id)) >= over;
}

/** How long the removal of a refused row may take before the response goes out without it. */
const REMOVE_OWN_ROW_TIMEOUT_MS = 5_000;

/**
 * Best effort: when the database is down or hangs this fails as well; it is logged, and the 409
 * or the check's own error is what the client gets. The row may then stay (cap + 1; after a
 * timeout the delete can still land) until the user deletes a view; `makeRoom` still refuses
 * (or, on the demo, evicts) at the cap meanwhile.
 */
async function removeOwnRow(app: FastifyInstance, userId: string, id: string): Promise<void> {
  try {
    await withTimeout(
      app.prisma.savedView.deleteMany({ where: { id, userId } }),
      REMOVE_OWN_ROW_TIMEOUT_MS,
    );
  } catch (err: unknown) {
    app.log.warn({ err, id }, "saved views: could not confirm the removal of a view past the cap");
  }
}

async function saveWithinCap(
  app: FastifyInstance,
  userId: string,
  input: ValidInput,
  demo: boolean,
): Promise<OwnSavedView> {
  await assertNameFree(app, userId, input.nameKey);
  await makeRoom(app, userId, demo);
  let view: OwnSavedView;
  try {
    view = await app.prisma.savedView.create({ data: { ...input, userId }, select: OWN_FIELDS });
  } catch (err: unknown) {
    if (isUniqueViolation(err)) throw app.httpErrors.conflict(NAME_TAKEN);
    throw err;
  }
  let fits = false;
  try {
    fits = await fitsUnderCap(app, userId, view.id, demo);
  } finally {
    // Over the cap, or the check itself failed (a 500 should not leave the row behind)
    if (!fits) await removeOwnRow(app, userId, view.id);
  }
  if (!fits) throw limitReached(app, app.config.MAX_SAVED_VIEWS_PER_USER);
  return view;
}

/** Oldest first; ties (same `createdAt`) by id. */
export function listSavedViews(app: FastifyInstance, userId: string): Promise<OwnSavedView[]> {
  return app.prisma.savedView.findMany({
    where: { userId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: LIST_LIMIT,
    select: OWN_FIELDS,
  });
}

export async function createSavedView(
  app: FastifyInstance,
  userId: string,
  body: SavedViewBody,
): Promise<OwnSavedView> {
  const input = validInput(app, body);
  if (!(await isDemoAccount(app, userId))) return saveWithinCap(app, userId, input, false);
  return oneDemoSaveAtATime(app, () => saveWithinCap(app, userId, input, true));
}

/** Full replace. `null`: no such view of this user (a malformed id included). */
export async function updateSavedView(
  app: FastifyInstance,
  userId: string,
  id: string,
  body: SavedViewBody,
): Promise<OwnSavedView | null> {
  if (!OBJECT_ID.test(id)) return null;
  const input = validInput(app, body);
  const own = await app.prisma.savedView.findFirst({ where: { id, userId }, select: { id: true } });
  if (!own) return null;
  await assertNameFree(app, userId, input.nameKey, id);
  try {
    const { count } = await app.prisma.savedView.updateMany({ where: { id, userId }, data: input });
    if (count === 0) return null;
  } catch (err: unknown) {
    if (isUniqueViolation(err)) throw app.httpErrors.conflict(NAME_TAKEN);
    throw err;
  }
  return app.prisma.savedView.findFirst({ where: { id, userId }, select: OWN_FIELDS });
}

export async function deleteSavedView(
  app: FastifyInstance,
  userId: string,
  id: string,
): Promise<boolean> {
  if (!OBJECT_ID.test(id)) return false;
  const { count } = await app.prisma.savedView.deleteMany({ where: { id, userId } });
  return count > 0;
}
