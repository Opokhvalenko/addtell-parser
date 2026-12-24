import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { escapeHtml } from "../../utils/escape-html.js";
import { withTimeout } from "../../utils/with-timeout.js";
import { sanitizeCreativeHtml } from "./creative.js";
import type { LineItemBody } from "./schemas.js";
import { createLineItem, firstSize } from "./service/create.js";
import { deleteOwnLineItem } from "./service/manage.js";
import { normalizeGeo, normalizeSizes } from "./utils/validate.js";

/**
 * The sample ads of the shared demo account (AFE-R61). Visitors may pause or delete them, and
 * the demo account is shared, so the set is put back at every demo sign-in instead of seeded
 * once. The advertisers are invented; the creatives are plain HTML with no links or images.
 */
export type DemoAd = {
  name: string;
  size: string;
  active: boolean;
  minCpm: number;
  maxCpm: number;
  geo: readonly string[];
  frequencyPerDay?: number;
  headline: string;
  tagline: string;
  cta: string;
  /** `#rrggbb`: put into a style attribute as is. */
  background: `#${string}`;
  accent: `#${string}`;
};

/**
 * Table order is the order «My ads» shows (newest first): created from the last entry to the
 * first. One active ad per slot size of the site, each above the operator's 1.00 CPM, so a demo
 * session sees them win. Only the paused ad has a frequency cap: every bid of a capped ad counts
 * as an impression, and a cap on an active ad would hide it after a few page loads.
 */
export const DEMO_ADS: readonly DemoAd[] = [
  {
    name: "Fernhill Coffee — winter blend",
    size: "300x250",
    active: true,
    minCpm: 1.2,
    maxCpm: 2.4,
    geo: [],
    headline: "Fernhill Coffee",
    tagline: "Winter blend: cocoa, orange peel and a slow finish",
    cta: "Order a bag",
    background: "#3b2a20",
    accent: "#f2c48d",
  },
  {
    name: "Velo Lane Bikes — city commuter",
    size: "728x90",
    active: true,
    minCpm: 1.1,
    maxCpm: 2.2,
    geo: [],
    headline: "Velo Lane Bikes",
    tagline: "The city commuter: 11 kg, belt drive, lights built in",
    cta: "Book a test ride",
    background: "#123b4a",
    accent: "#7fd6c2",
  },
  {
    name: "Paperback Corner — weekend sale",
    size: "970x90",
    active: true,
    minCpm: 1.3,
    maxCpm: 2.6,
    geo: [],
    headline: "Paperback Corner",
    tagline: "Weekend sale: second book half price, Friday to Sunday",
    cta: "Browse the shelves",
    background: "#4a1f2e",
    accent: "#ffd27a",
  },
  {
    name: "Saltway Travel — last-minute trips",
    size: "320x50",
    active: true,
    minCpm: 1.1,
    maxCpm: 2.0,
    geo: [],
    headline: "Saltway Travel",
    tagline: "Last-minute trips from 89 EUR",
    cta: "See trips",
    background: "#0f3d66",
    accent: "#ffe08a",
  },
  {
    name: "Kettle & Oak Fitness — new year plan",
    size: "300x250",
    active: false,
    minCpm: 1.5,
    maxCpm: 3.0,
    geo: ["UA", "PL", "DE"],
    frequencyPerDay: 3,
    headline: "Kettle & Oak Fitness",
    tagline: "New year plan: 12 weeks, 3 sessions a week, coach included",
    cta: "Start in January",
    background: "#22302a",
    accent: "#c6e377",
  },
];

/** Visitor ads older than this are removed at the restore, so the next visitor starts clean. */
export const DEMO_VISITOR_AD_TTL_MS = 2 * 60 * 60 * 1000;
/** Upper bound of the restore inside the sign-in: the demo must not wait on its own seed. */
export const DEMO_RESTORE_TIMEOUT_MS = 5_000;

/**
 * A creative younger than this is never removed as unused: another server instance may have
 * created it and not yet written its line item.
 */
const UNUSED_CREATIVE_GRACE_MS = 60_000;

/** Wide, short slots get one line; the rest stack headline, tagline and button. */
const ONE_LINE_MAX_HEIGHT = 90;
/** Below this height (the 50 px phone banner) there is room for the name and the button only. */
const TAGLINE_MIN_HEIGHT = 45;
const HEADLINE_FONT_PX = { oneLine: 16, stacked: 20 } as const;
const TAGLINE_FONT_PX = 13;

/** The flex rules and headline size for a slot of this height. */
function layoutOf(height: number): { flex: string; headlinePx: number } {
  if (height <= ONE_LINE_MAX_HEIGHT) {
    return {
      flex: "flex-direction:row;justify-content:space-between;gap:12px;padding:0 16px",
      headlinePx: HEADLINE_FONT_PX.oneLine,
    };
  }
  return {
    flex: "flex-direction:column;justify-content:center;gap:10px;padding:16px",
    headlinePx: HEADLINE_FONT_PX.stacked,
  };
}

/** The tagline span, or nothing when the slot is too short for it. */
function taglineHtml(ad: DemoAd, height: number): string {
  if (height <= TAGLINE_MIN_HEIGHT) return "";
  return `<span style="font-size:${TAGLINE_FONT_PX}px">${escapeHtml(ad.tagline)}</span>`;
}

export function demoAdHtml(ad: DemoAd): string {
  const { w, h } = firstSize([ad.size]);
  const layout = layoutOf(h);
  const box = [
    `width:${w}px;height:${h}px;box-sizing:border-box;overflow:hidden`,
    `background:${ad.background};color:#ffffff;font-family:Arial,sans-serif`,
    "display:flex;align-items:center;text-align:center",
    layout.flex,
  ].join(";");
  const button = `background:${ad.accent};color:#1a1a1a;padding:6px 12px;border-radius:4px;white-space:nowrap;font-weight:bold`;
  return [
    `<div style="${box}">`,
    `<strong style="color:${ad.accent};font-size:${layout.headlinePx}px">${escapeHtml(ad.headline)}</strong>`,
    taglineHtml(ad, h),
    `<span style="${button}">${escapeHtml(ad.cta)}</span>`,
    "</div>",
  ].join("");
}

/** The entry as the create form would send it; a test checks it against the route schema. */
export function demoAdBody(ad: DemoAd): LineItemBody {
  // Absent, not `undefined`, for an uncapped ad
  const optional: Pick<LineItemBody, "frequencyPerDay"> = {};
  if (ad.frequencyPerDay !== undefined) optional.frequencyPerDay = ad.frequencyPerDay;
  return {
    name: ad.name,
    sizes: [ad.size],
    adType: "banner",
    geo: [...ad.geo],
    minCpm: ad.minCpm,
    maxCpm: ad.maxCpm,
    ...optional,
    html: demoAdHtml(ad),
  };
}

/** The stored (sanitised) html of each entry, the form a matching creative has in the database. */
function storedHtml(ad: DemoAd): string {
  return sanitizeCreativeHtml(demoAdHtml(ad));
}

export type RestoreOutcome = { created: number; updated: number; removed: number };

type OwnItem = {
  id: string;
  name: string;
  sizes: string[];
  adType: string;
  geo: string[];
  minCpm: number | null;
  maxCpm: number | null;
  frequencyPerDay: number | null;
  active: boolean;
  createdAt: Date;
  creativeId: string;
};

type EntryFields = {
  active: boolean;
  minCpm: number;
  maxCpm: number;
  geo: string[];
  frequencyPerDay: number | null;
};

/** `html` is undefined when the item's creative is gone: such an item never matches. */
function matchesEntry(item: OwnItem, html: string | null | undefined, ad: DemoAd): boolean {
  const sizes = normalizeSizes([ad.size]);
  return (
    item.adType === "banner" &&
    item.sizes.length === sizes.length &&
    item.sizes.every((s, i) => s === sizes[i]) &&
    html === storedHtml(ad)
  );
}

/** The fields a visitor can change (only `active`) or a restore resets, as the entry wants them. */
function fieldsFor(ad: DemoAd): EntryFields {
  return {
    active: ad.active,
    minCpm: ad.minCpm,
    maxCpm: ad.maxCpm,
    geo: normalizeGeo(ad.geo),
    frequencyPerDay: ad.frequencyPerDay ?? null,
  };
}

function differs(item: OwnItem, ad: DemoAd): boolean {
  const want = fieldsFor(ad);
  return (
    item.active !== want.active ||
    item.minCpm !== want.minCpm ||
    item.maxCpm !== want.maxCpm ||
    item.frequencyPerDay !== want.frequencyPerDay ||
    item.geo.length !== want.geo.length ||
    item.geo.some((g, i) => g !== want.geo[i])
  );
}

export type RestoreOptions = {
  now?: () => number;
  log?: FastifyBaseLogger;
  timeoutMs?: number;
};

/**
 * Puts the demo set back for the demo owner, in one sequential pass:
 * 1. an item with a set name but other content (a visitor's ad named like one) is removed, and of
 *    several matching items the oldest (`createdAt`, then `id`) stays;
 * 2. visitor ads older than DEMO_VISITOR_AD_TTL_MS are removed;
 * 3. the oldest visitor ads make room, so the caps never prune a set item while it is created;
 * 4. missing entries are created through the form's create path, last entry first;
 * 5. kept entries get their fields back, written only when one differs.
 * An intact set writes nothing. Callers must pass the demo account's id only.
 */
async function restoreOnce(
  app: FastifyInstance,
  ownerId: string,
  opts: RestoreOptions,
): Promise<RestoreOutcome> {
  const outcome: RestoreOutcome = { created: 0, updated: 0, removed: 0 };
  const lineCap = app.config.MAX_LINE_ITEMS_PER_USER;
  const creativeCap = app.config.MAX_CREATIVES_PER_USER;
  if (lineCap < DEMO_ADS.length || creativeCap < DEMO_ADS.length) {
    opts.log?.warn({ lineCap, creativeCap }, "demo ads: the caps are below the set size, skipped");
    return outcome;
  }

  const items: OwnItem[] = await app.prisma.lineItem.findMany({
    where: { ownerId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      name: true,
      sizes: true,
      adType: true,
      geo: true,
      minCpm: true,
      maxCpm: true,
      frequencyPerDay: true,
      active: true,
      createdAt: true,
      creativeId: true,
    },
  });
  // Read apart from the items: an item whose creative is gone must not fail the whole read
  const creatives = await app.prisma.creative.findMany({
    where: { ownerId, id: { in: items.map((item) => item.creativeId) } },
    select: { id: true, html: true },
  });
  const htmlById = new Map(creatives.map((c) => [c.id, c.html]));

  const byName = new Map(DEMO_ADS.map((ad) => [ad.name, ad]));
  const kept = new Map<string, OwnItem>();
  const visitors: OwnItem[] = [];
  const remove: string[] = [];
  const staleBefore = (opts.now ?? Date.now)() - DEMO_VISITOR_AD_TTL_MS;
  for (const item of items) {
    const ad = byName.get(item.name);
    if (ad) {
      const html = htmlById.get(item.creativeId);
      if (!kept.has(ad.name) && matchesEntry(item, html, ad)) kept.set(ad.name, item);
      else remove.push(item.id);
    } else if (item.createdAt.getTime() < staleBefore) {
      remove.push(item.id);
    } else {
      visitors.push(item);
    }
  }

  const removeItem = async (id: string) => {
    if (await deleteOwnLineItem(app, ownerId, id)) outcome.removed++;
  };
  for (const id of remove) await removeItem(id);

  const missing = DEMO_ADS.filter((ad) => !kept.has(ad.name));
  if (missing.length > 0) {
    // Oldest visitor ads first, until both caps leave room for every missing entry
    const roomNeeded = async () =>
      (await app.prisma.lineItem.count({ where: { ownerId } })) + missing.length > lineCap ||
      (await app.prisma.creative.count({ where: { ownerId } })) + missing.length > creativeCap;
    await deleteUnusedCreatives(app, ownerId, (opts.now ?? Date.now)());
    for (const visitor of visitors) {
      if (!(await roomNeeded())) break;
      await removeItem(visitor.id);
    }

    for (const ad of [...missing].reverse()) {
      await createLineItem(app, ownerId, { ...demoAdBody(ad), active: ad.active });
      outcome.created++;
    }
  }

  for (const [name, item] of kept) {
    const ad = byName.get(name);
    if (!ad || !differs(item, ad)) continue;
    const { count } = await app.prisma.lineItem.updateMany({
      where: { id: item.id, ownerId },
      data: fieldsFor(ad),
    });
    outcome.updated += count;
  }
  return outcome;
}

/**
 * Creatives of the owner that no line item uses (e.g. left by a visitor's failed create). A
 * creative younger than UNUSED_CREATIVE_GRACE_MS stays: its line item may be on its way.
 */
async function deleteUnusedCreatives(
  app: FastifyInstance,
  ownerId: string,
  now: number,
): Promise<void> {
  const used = await app.prisma.lineItem.findMany({
    where: { ownerId },
    select: { creativeId: true },
  });
  await app.prisma.creative.deleteMany({
    where: {
      ownerId,
      id: { notIn: used.map((li) => li.creativeId) },
      createdAt: { lt: new Date(now - UNUSED_CREATIVE_GRACE_MS) },
    },
  });
}

/**
 * How long a running pass holds the lock. Prisma on MongoDB has no default query timeout, so a
 * pass can hang on one await; after this a new sign-in starts a fresh pass instead of joining it.
 * Far above a normal pass (well under a second); an old pass that ends late only adds copies, and
 * the next pass keeps the oldest of each.
 */
export const DEMO_RESTORE_LEASE_MS = 30_000;

type RunningPass = { pass: Promise<RestoreOutcome>; startedAt: number };

// One restore per database client and owner at a time: parallel demo sign-ins join it. Keyed by
// `app.prisma`, which the root and every encapsulated plugin instance share.
const running = new WeakMap<object, Map<string, RunningPass>>();

/**
 * The shared restore. The lock holds the pass itself until it ends or its lease runs out, so
 * passes do not overlap in one process; each caller's wait is bounded by `timeoutMs`.
 */
export function restoreDemoAds(
  app: FastifyInstance,
  ownerId: string,
  opts: RestoreOptions = {},
): Promise<RestoreOutcome> {
  let owners = running.get(app.prisma);
  if (!owners) {
    owners = new Map();
    running.set(app.prisma, owners);
  }
  const now = (opts.now ?? Date.now)();
  let entry = owners.get(ownerId);
  if (!entry || now - entry.startedAt > DEMO_RESTORE_LEASE_MS) {
    const lock = owners;
    const started: RunningPass = {
      pass: restoreOnce(app, ownerId, opts).finally(() => {
        // A pass replaced after its lease must not release its successor's lock
        if (lock.get(ownerId) === started) lock.delete(ownerId);
      }),
      startedAt: now,
    };
    entry = started;
    owners.set(ownerId, entry);
  }
  return withTimeout(entry.pass, opts.timeoutMs ?? DEMO_RESTORE_TIMEOUT_MS);
}

/**
 * @internal Test hook: the pass without the per-owner lock, as two server instances would run it.
 */
export const restoreDemoAdsUnlocked = restoreOnce;

/**
 * The sign-in's call: bounded in time, and never throws. A failed or slow restore is logged and
 * the next demo sign-in tries again; the session itself must not depend on the sample ads.
 */
export async function restoreDemoAdsForSignIn(
  app: FastifyInstance,
  ownerId: string,
  log: FastifyBaseLogger,
  timeoutMs = DEMO_RESTORE_TIMEOUT_MS,
): Promise<void> {
  try {
    const outcome = await restoreDemoAds(app, ownerId, { log, timeoutMs });
    if (outcome.created + outcome.updated + outcome.removed > 0) {
      log.info(outcome, "demo ads restored");
    }
  } catch (err: unknown) {
    log.warn({ err }, "demo ads: restore failed, the sign-in goes on");
  }
}
