import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { isUniqueViolation } from "../../utils/errors.js";
import { withTimeout } from "../../utils/with-timeout.js";
import {
  DEMO_RESTORE_LEASE_MS,
  DEMO_RESTORE_TIMEOUT_MS,
  DEMO_VISITOR_AD_TTL_MS,
} from "../adserver/demo-ads.js";
import type { GroupKey, MetricKey } from "../analytics/store.js";
import { nameKeyOf } from "./name.js";

export type DemoSavedView = {
  name: string;
  groupBy: readonly GroupKey[];
  metrics: readonly MetricKey[];
};

/** The sample views every demo visitor finds on Statistics. */
export const DEMO_SAVED_VIEWS: readonly DemoSavedView[] = [
  { name: "Daily auctions", groupBy: ["day"], metrics: ["count"] },
  { name: "Wins by adapter", groupBy: ["adapter"], metrics: ["wins", "cpmAvg"] },
];

/** A view with one of these keys is a sample: never evicted, reset at each demo sign-in. */
export const DEMO_SAVED_VIEW_KEYS: readonly string[] = DEMO_SAVED_VIEWS.map((view) =>
  nameKeyOf(view.name),
);

export type SavedViewRestoreOutcome = { created: number; updated: number; removed: number };

export type SavedViewRestoreOptions = { now?: () => number; timeoutMs?: number };

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item, i) => item === b[i]);

const visitorViews = (userId: string) => ({
  userId,
  nameKey: { notIn: [...DEMO_SAVED_VIEW_KEYS] },
});

/**
 * Deletes up to `n` of the demo account's least recently changed visitor views: never a sample,
 * never `keepId` (the view just saved). Returns how many went.
 */
export async function evictVisitorViews(
  app: FastifyInstance,
  userId: string,
  n: number,
  keepId?: string,
): Promise<number> {
  const oldest = await app.prisma.savedView.findMany({
    where: { ...visitorViews(userId), ...(keepId ? { id: { not: keepId } } : {}) },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: n,
    select: { id: true },
  });
  if (oldest.length === 0) return 0;
  const { count } = await app.prisma.savedView.deleteMany({
    where: { userId, id: { in: oldest.map((view) => view.id) } },
  });
  return count;
}

/** Visitor views past the TTL, then the oldest ones until the samples fit under the cap. */
async function removeVisitorViews(
  app: FastifyInstance,
  userId: string,
  now: number,
): Promise<number> {
  const visitor = visitorViews(userId);
  const expired = await app.prisma.savedView.deleteMany({
    where: { ...visitor, updatedAt: { lt: new Date(now - DEMO_VISITOR_AD_TTL_MS) } },
  });
  const left = await app.prisma.savedView.count({ where: visitor });
  const excess = left + DEMO_SAVED_VIEWS.length - app.config.MAX_SAVED_VIEWS_PER_USER;
  if (excess <= 0) return expired.count;
  return expired.count + (await evictVisitorViews(app, userId, excess));
}

/**
 * Puts each sample back as `DEMO_SAVED_VIEWS` has it; writes nothing for an intact one. A demo
 * save running meanwhile can leave the account over the cap by up to the number of samples; the
 * next save or demo sign-in trims it back.
 */
async function restoreSamples(
  app: FastifyInstance,
  userId: string,
): Promise<{ created: number; updated: number }> {
  const existing = await app.prisma.savedView.findMany({
    where: { userId, nameKey: { in: [...DEMO_SAVED_VIEW_KEYS] } },
    select: { id: true, name: true, nameKey: true, groupBy: true, metrics: true },
  });
  let created = 0;
  let updated = 0;
  for (const sample of DEMO_SAVED_VIEWS) {
    const nameKey = nameKeyOf(sample.name);
    const data = { name: sample.name, groupBy: [...sample.groupBy], metrics: [...sample.metrics] };
    const found = existing.find((view) => view.nameKey === nameKey);
    if (found) {
      const intact =
        found.name === data.name &&
        sameList(found.groupBy, data.groupBy) &&
        sameList(found.metrics, data.metrics);
      if (intact) continue;
      const { count } = await app.prisma.savedView.updateMany({
        where: { id: found.id, userId },
        data,
      });
      updated += count;
      continue;
    }
    try {
      await app.prisma.savedView.create({ data: { ...data, nameKey, userId } });
      created += 1;
    } catch (err: unknown) {
      // Another instance's sign-in created it a moment ago: the sample is there
      if (!isUniqueViolation(err)) throw err;
    }
  }
  return { created, updated };
}

async function restoreOnce(
  app: FastifyInstance,
  userId: string,
  opts: SavedViewRestoreOptions,
): Promise<SavedViewRestoreOutcome> {
  const removed = await removeVisitorViews(app, userId, (opts.now ?? Date.now)());
  return { ...(await restoreSamples(app, userId)), removed };
}

/** @internal Test hook: the pass without the per-owner lock, as two server instances run it. */
export const restoreDemoSavedViewsUnlocked = restoreOnce;

type RunningPass = { pass: Promise<SavedViewRestoreOutcome>; startedAt: number };

// One pass per database client and owner at a time; parallel demo sign-ins join it (as demo ads)
const running = new WeakMap<object, Map<string, RunningPass>>();

/** The shared restore: passes do not overlap in one process; each wait is bounded. */
export function restoreDemoSavedViews(
  app: FastifyInstance,
  userId: string,
  opts: SavedViewRestoreOptions = {},
): Promise<SavedViewRestoreOutcome> {
  let owners = running.get(app.prisma);
  if (!owners) {
    owners = new Map();
    running.set(app.prisma, owners);
  }
  const now = (opts.now ?? Date.now)();
  let entry = owners.get(userId);
  if (!entry || now - entry.startedAt > DEMO_RESTORE_LEASE_MS) {
    const lock = owners;
    const started: RunningPass = {
      pass: restoreOnce(app, userId, opts).finally(() => {
        // A pass replaced after its lease must not release its successor's lock
        if (lock.get(userId) === started) lock.delete(userId);
      }),
      startedAt: now,
    };
    entry = started;
    owners.set(userId, entry);
  }
  return withTimeout(entry.pass, opts.timeoutMs ?? DEMO_RESTORE_TIMEOUT_MS);
}

/** The sign-in's call: bounded in time and never throws; the next demo sign-in tries again. */
export async function restoreDemoSavedViewsForSignIn(
  app: FastifyInstance,
  userId: string,
  log: FastifyBaseLogger,
  timeoutMs = DEMO_RESTORE_TIMEOUT_MS,
): Promise<void> {
  try {
    const outcome = await restoreDemoSavedViews(app, userId, { timeoutMs });
    if (outcome.created + outcome.updated + outcome.removed > 0) {
      log.info(outcome, "demo saved views restored");
    }
  } catch (err: unknown) {
    log.warn({ err }, "demo saved views: restore failed, the sign-in goes on");
  }
}
