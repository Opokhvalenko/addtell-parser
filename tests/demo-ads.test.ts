import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, mock, test } from "node:test";
import { Value } from "@sinclair/typebox/value";
import type { FastifyInstance } from "fastify";
import {
  DEMO_ADS,
  DEMO_RESTORE_LEASE_MS,
  DEMO_VISITOR_AD_TTL_MS,
  demoAdBody,
  restoreDemoAds,
  restoreDemoAdsForSignIn,
  restoreDemoAdsUnlocked,
} from "../src/modules/adserver/demo-ads.js";
import { HOUSE_AD_CPM } from "../src/modules/adserver/house-ads.js";
import { lineItemBodySchema } from "../src/modules/adserver/schemas.js";
import { createLineItem } from "../src/modules/adserver/service/create.js";
import {
  clearFrequencyCounters,
  closeTestApp,
  createAccount,
  createTestAppWithEnv,
  signInAs,
  stubQuery,
} from "./setup.js";

const DEMO_EMAIL = "demo@example.com";
const OPERATOR_EMAIL = "operator@example.com";
const VISITOR_EMAIL = "visitor@example.com";
/** The operator's house ads (`npm run seed:demo-ads`) bid this. */
const OPERATOR_CPM = HOUSE_AD_CPM;
/** Every slot size of the site (FE `src/components/ads/placements.ts`). */
const SITE_SIZES = new Set(["970x90", "728x90", "320x50", "300x250"]);
const LINE_CAP = 20;
const SHORT_TIMEOUT_MS = 50;
/** A creative a moment old, and one past the 60 s grace of the unused-creative cleanup. */
const JUST_NOW_MS = 1_000;
const PAST_GRACE_MS = 2 * 60_000;
/** Slows each line item write of a restore, so a second pass starts while the first is busy. */
const SLOW_CREATE_MS = 40;
const SECOND_PASS_DELAY_MS = 10;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Delays a Prisma query method, then runs the real one with the same arguments. */
function slowDown<T extends object>(
  delegate: T,
  method: keyof T & string,
  ms: number,
  onCall: () => void = () => {},
): () => void {
  const original = delegate[method] as unknown as (...args: unknown[]) => Promise<unknown>;
  const slow = (...args: unknown[]) => {
    onCall();
    return sleep(ms).then(() => original.apply(delegate, args));
  };
  return stubQuery(delegate, method, slow as () => Promise<unknown>);
}

type Own = {
  id: string;
  name: string;
  sizes: string[];
  adType: string;
  geo: string[];
  minCpm: number | null;
  maxCpm: number | null;
  frequencyPerDay: number | null;
  active: boolean;
  creativeId: string;
  createdAt: string;
};

const byName = (name: string) => {
  const ad = DEMO_ADS.find((a) => a.name === name);
  if (!ad) throw new Error(`no demo ad ${name}`);
  return ad;
};
const [FIRST, , , PHONE] = DEMO_ADS;
const PAUSED = DEMO_ADS.find((a) => !a.active);

describe("demo account sample ads (AFE-R61)", () => {
  let app: FastifyInstance;
  let demoId = "";

  const demoLogin = () => app.inject({ method: "POST", url: "/api/auth/demo", payload: {} });
  const sessionOf = (res: Awaited<ReturnType<typeof demoLogin>>) =>
    `token=${res.cookies.find((c) => c.name === "token")?.value ?? ""}`;

  async function signInDemo(): Promise<string> {
    const res = await demoLogin();
    assert.equal(res.statusCode, 200);
    return sessionOf(res);
  }

  async function mine(cookie: string): Promise<Own[]> {
    const res = await app.inject({
      method: "GET",
      url: "/api/adserver/line-items",
      headers: { cookie },
    });
    assert.equal(res.statusCode, 200);
    return (res.json() as { items: Own[] }).items;
  }

  async function createAd(cookie: string, body: Record<string, unknown>): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/adserver/line-items",
      headers: { cookie },
      payload: { sizes: ["300x250"], adType: "banner", html: "<b>visitor ad</b>", ...body },
    });
    assert.equal(res.statusCode, 201, res.body);
    return (res.json() as { id: string }).id;
  }

  const setNames = (items: Own[]) => items.filter((i) => DEMO_ADS.some((a) => a.name === i.name));

  before(async () => {
    app = await createTestAppWithEnv({
      DEMO_ACCOUNT_EMAIL: DEMO_EMAIL,
      PUBLIC_AD_OWNER_EMAILS: OPERATOR_EMAIL,
      MAX_LINE_ITEMS_PER_USER: String(LINE_CAP),
      MAX_CREATIVES_PER_USER: String(LINE_CAP),
    });
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await clearFrequencyCounters(app);
    await app.prisma.lineItem.deleteMany();
    await app.prisma.creative.deleteMany();
    await app.prisma.refreshToken.deleteMany();
    await app.prisma.user.deleteMany();
    await createAccount(app, DEMO_EMAIL, "private-demo-password");
    const demo = await app.prisma.user.findUniqueOrThrow({ where: { email: DEMO_EMAIL } });
    demoId = demo.id;
  });

  describe("the set itself", () => {
    test("at least 5 ads, unique names, one paused, only the site's slot sizes", () => {
      assert.ok(DEMO_ADS.length >= 5);
      assert.equal(new Set(DEMO_ADS.map((a) => a.name)).size, DEMO_ADS.length);
      assert.ok(
        DEMO_ADS.some((a) => !a.active),
        "a paused ad shows the paused state",
      );
      for (const size of SITE_SIZES) {
        assert.ok(
          DEMO_ADS.some((a) => a.active && a.size === size),
          `an active ad for ${size}`,
        );
      }
      for (const ad of DEMO_ADS) {
        assert.ok(SITE_SIZES.has(ad.size), ad.size);
        // Colours go into a style attribute unescaped
        for (const colour of [ad.background, ad.accent]) assert.match(colour, /^#[0-9a-f]{6}$/i);
      }
    });

    test("every entry is a valid create-form body; CPMs beat the operator; no cap on active ads", () => {
      const schema = lineItemBodySchema(app.config.MAX_LINE_ITEM_CPM);
      for (const ad of DEMO_ADS) {
        const body = demoAdBody(ad);
        assert.equal(
          Value.Check(schema, body),
          true,
          `${ad.name}: ${[...Value.Errors(schema, body)][0]?.message}`,
        );
        assert.ok(ad.minCpm <= ad.maxCpm, ad.name);
        assert.ok(ad.maxCpm > OPERATOR_CPM, ad.name);
        if (ad.active) assert.equal(ad.frequencyPerDay, undefined, `${ad.name} must not be capped`);
      }
    });
  });

  test("an empty demo account gets the whole set at sign-in, in table order", async () => {
    const items = await mine(await signInDemo());
    assert.deepEqual(
      items.map((i) => i.name),
      DEMO_ADS.map((a) => a.name),
      "newest first = table order",
    );
    for (const item of items) {
      const ad = byName(item.name);
      assert.deepEqual(item.sizes, [ad.size]);
      assert.equal(item.adType, "banner");
      assert.equal(item.active, ad.active);
      assert.equal(item.minCpm, ad.minCpm);
      assert.equal(item.maxCpm, ad.maxCpm);
      assert.deepEqual(item.geo, [...ad.geo]);
      assert.equal(item.frequencyPerDay, ad.frequencyPerDay ?? null);
    }
  });

  test("deleted ads come back and a paused one is active again; the visitor's own ad stays", async () => {
    const session = await signInDemo();
    const visitorAd = await createAd(session, { name: "My first ad" });
    const [a, b, c] = (await mine(session)).filter((i) => i.name !== "My first ad" && i.active);
    assert.ok(a && b && c);
    for (const id of [a.id, b.id]) {
      const del = await app.inject({
        method: "DELETE",
        url: `/api/adserver/line-items/${id}`,
        headers: { cookie: session },
      });
      assert.equal(del.statusCode, 204);
    }
    const paused = await app.inject({
      method: "PATCH",
      url: `/api/adserver/line-items/${c.id}`,
      headers: { cookie: session },
      payload: { active: false },
    });
    assert.equal(paused.statusCode, 200);

    const items = await mine(await signInDemo());
    assert.equal(setNames(items).length, DEMO_ADS.length);
    assert.equal(items.find((i) => i.id === c.id)?.active, true, "the paused ad is active again");
    assert.ok(
      items.some((i) => i.id === visitorAd),
      "the visitor's ad is untouched",
    );
  });

  test("an intact set writes nothing: same ids, dates and creatives", async () => {
    const before = await mine(await signInDemo());
    const second = await restoreDemoAds(app, demoId);
    assert.deepEqual(second, { created: 0, updated: 0, removed: 0 });
    const afterwards = await mine(await signInDemo());
    assert.deepEqual(afterwards, before);
  });

  test("a visitor ad with a set name but other content is replaced by the set entry", async () => {
    const session = await signInDemo();
    const original = (await mine(session)).find((i) => i.name === FIRST?.name);
    assert.ok(original && FIRST);
    await app.inject({
      method: "DELETE",
      url: `/api/adserver/line-items/${original.id}`,
      headers: { cookie: session },
    });
    const impostor = await createAd(session, {
      name: FIRST.name,
      sizes: [FIRST.size],
      html: '<a href="https://example.com">visit</a>',
    });

    const items = await mine(await signInDemo());
    const named = items.filter((i) => i.name === FIRST.name);
    assert.equal(named.length, 1);
    assert.notEqual(named[0]?.id, impostor, "the visitor's copy is gone");
    const creative = await app.prisma.creative.findUniqueOrThrow({
      where: { id: named[0]?.creativeId ?? "" },
    });
    assert.ok(!creative.html?.includes("example.com"));
    assert.ok(creative.html?.includes(FIRST.headline));
  });

  test("of two matching copies the oldest stays", async () => {
    // Two server instances would leave this: every entry twice, the older copy first
    for (let copy = 0; copy < 2; copy++) {
      for (const ad of [...DEMO_ADS].reverse()) {
        await createLineItem(app, demoId, { ...demoAdBody(ad), active: ad.active });
      }
      if (copy === 0) {
        // The first copies are clearly older, so `createdAt` alone decides which one stays
        await app.prisma.lineItem.updateMany({
          where: { ownerId: demoId },
          data: { createdAt: new Date(Date.now() - PAST_GRACE_MS) },
        });
      }
    }
    const all = await app.prisma.lineItem.findMany({
      where: { ownerId: demoId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    assert.equal(all.length, 2 * DEMO_ADS.length);
    const oldest = new Map<string, string>();
    for (const item of all) if (!oldest.has(item.name)) oldest.set(item.name, item.id);

    const outcome = await restoreDemoAds(app, demoId);
    assert.deepEqual(outcome, { created: 0, updated: 0, removed: DEMO_ADS.length });
    const items = await app.prisma.lineItem.findMany({ where: { ownerId: demoId } });
    assert.equal(items.length, DEMO_ADS.length, "one per name");
    for (const item of items)
      assert.equal(item.id, oldest.get(item.name), `${item.name}: oldest kept`);
    assert.equal(await app.prisma.creative.count({ where: { ownerId: demoId } }), DEMO_ADS.length);
  });

  test("two passes at once (two instances) end with one ad per name after the next pass", async () => {
    await Promise.all([
      restoreDemoAdsUnlocked(app, demoId, {}),
      restoreDemoAdsUnlocked(app, demoId, {}),
    ]);
    const copies = await app.prisma.lineItem.count({ where: { ownerId: demoId } });
    assert.ok(copies > DEMO_ADS.length, "the passes overlapped and made copies");
    await restoreDemoAds(app, demoId);
    assert.equal(await app.prisma.lineItem.count({ where: { ownerId: demoId } }), DEMO_ADS.length);
    assert.equal(await app.prisma.creative.count({ where: { ownerId: demoId } }), DEMO_ADS.length);
  });

  test("an unused creative is removed only past its grace: a young one may get its ad yet", async () => {
    const unused = (age: number) =>
      app.prisma.creative.create({
        data: {
          ownerId: demoId,
          filename: "unused.html",
          url: "",
          mime: "text/html",
          html: "<b>unused</b>",
          createdAt: new Date(Date.now() - age),
        },
        select: { id: true },
      });
    const young = await unused(JUST_NOW_MS);
    const old = await unused(PAST_GRACE_MS);
    // A missing entry makes the pass clean up before it creates
    await restoreDemoAds(app, demoId);
    const left = await app.prisma.creative.findMany({
      where: { id: { in: [young.id, old.id] } },
      select: { id: true },
    });
    assert.deepEqual(
      left.map((c) => c.id),
      [young.id],
    );
  });

  test("a pass that starts while another creates leaves no ad without its creative", async () => {
    // Two server instances again; the second starts while the first waits on its first write
    const restoreSlow = slowDown(app.prisma.lineItem, "create", SLOW_CREATE_MS);
    try {
      const first = restoreDemoAdsUnlocked(app, demoId, {});
      await sleep(SECOND_PASS_DELAY_MS);
      await Promise.all([first, restoreDemoAdsUnlocked(app, demoId, {})]);
    } finally {
      restoreSlow();
    }
    const items = await app.prisma.lineItem.findMany({ where: { ownerId: demoId } });
    const creatives = new Set(
      (await app.prisma.creative.findMany({ where: { ownerId: demoId } })).map((c) => c.id),
    );
    for (const item of items) assert.ok(creatives.has(item.creativeId), `${item.name}: creative`);

    await restoreDemoAds(app, demoId);
    assert.equal(await app.prisma.lineItem.count({ where: { ownerId: demoId } }), DEMO_ADS.length);
    assert.equal(await app.prisma.creative.count({ where: { ownerId: demoId } }), DEMO_ADS.length);
  });

  test("parallel sign-ins in one process join one pass, even a slow one", async () => {
    const restoreSlow = slowDown(app.prisma.lineItem, "create", SLOW_CREATE_MS);
    try {
      const first = restoreDemoAds(app, demoId);
      await sleep(SECOND_PASS_DELAY_MS);
      const [a, b] = await Promise.all([first, restoreDemoAds(app, demoId)]);
      assert.deepEqual(a, { created: DEMO_ADS.length, updated: 0, removed: 0 });
      assert.deepEqual(b, a, "the second caller got the same pass");
    } finally {
      restoreSlow();
    }
    assert.equal(await app.prisma.lineItem.count({ where: { ownerId: demoId } }), DEMO_ADS.length);
    assert.equal(await app.prisma.creative.count({ where: { ownerId: demoId } }), DEMO_ADS.length);
  });

  test("a set ad whose creative is gone is replaced, not kept", async () => {
    const set = await mine(await signInDemo());
    const broken = set.find((i) => i.name === FIRST?.name);
    assert.ok(broken);
    // Prisma refuses to break the relation; another instance's cleanup would not ask it
    await app.prisma.$runCommandRaw({
      delete: "Creative",
      deletes: [{ q: { _id: { $oid: broken.creativeId } }, limit: 1 }],
    });

    const items = await mine(await signInDemo());
    const named = items.filter((i) => i.name === FIRST?.name);
    assert.equal(named.length, 1);
    assert.notEqual(named[0]?.id, broken.id);
    assert.equal(setNames(items).length, DEMO_ADS.length);
  });

  test("each changed field of a set ad (CPMs, geo, frequency) is put back", async () => {
    await signInDemo();
    assert.ok(PAUSED);
    const item = await app.prisma.lineItem.findFirstOrThrow({
      where: { ownerId: demoId, name: PAUSED.name },
    });
    const changes = [{ minCpm: 0.1 }, { maxCpm: 9.9 }, { geo: ["US"] }, { frequencyPerDay: null }];
    for (const data of changes) {
      await app.prisma.lineItem.update({ where: { id: item.id }, data });
      const outcome = await restoreDemoAds(app, demoId);
      assert.deepEqual(outcome, { created: 0, updated: 1, removed: 0 }, JSON.stringify(data));
      const back = await app.prisma.lineItem.findUniqueOrThrow({ where: { id: item.id } });
      assert.equal(back.minCpm, PAUSED.minCpm);
      assert.equal(back.maxCpm, PAUSED.maxCpm);
      assert.deepEqual([...back.geo].sort(), [...PAUSED.geo].sort());
      assert.equal(back.frequencyPerDay, PAUSED.frequencyPerDay);
    }
  });

  test("a set name with another size or ad type is replaced", async () => {
    const session = await signInDemo();
    const set = await mine(session);
    const [one, two] = set;
    assert.ok(one && two);
    await app.prisma.lineItem.update({ where: { id: one.id }, data: { sizes: ["160x600"] } });
    await app.prisma.lineItem.update({ where: { id: two.id }, data: { adType: "video" } });

    const outcome = await restoreDemoAds(app, demoId);
    assert.deepEqual(outcome, { created: 2, updated: 0, removed: 2 });
    const items = await mine(session);
    assert.ok(!items.some((i) => i.id === one.id || i.id === two.id));
    assert.equal(setNames(items).length, DEMO_ADS.length);
  });

  test("five parallel demo sign-ins end with one ad per name", async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => demoLogin()));
    for (const res of results) assert.equal(res.statusCode, 200);
    const items = await app.prisma.lineItem.findMany({ where: { ownerId: demoId } });
    assert.equal(items.length, DEMO_ADS.length);
  });

  test("at the cap, the oldest visitor ads make room and no set ad is pruned", async () => {
    const session = await signInDemo();
    const set = await mine(session);
    const keep = set.slice(0, 2);
    for (const item of set.slice(2)) {
      await app.inject({
        method: "DELETE",
        url: `/api/adserver/line-items/${item.id}`,
        headers: { cookie: session },
      });
    }
    const visitorIds: string[] = [];
    for (let i = 0; i < LINE_CAP - keep.length; i++) {
      visitorIds.push(await createAd(session, { name: `Visitor ad ${i}` }));
    }
    assert.equal(await app.prisma.lineItem.count({ where: { ownerId: demoId } }), LINE_CAP);

    const items = await mine(await signInDemo());
    assert.equal(setNames(items).length, DEMO_ADS.length, "the whole set");
    for (const k of keep)
      assert.ok(
        items.some((i) => i.id === k.id),
        `${k.name} kept its id`,
      );
    const missing = DEMO_ADS.length - keep.length;
    for (const id of visitorIds.slice(0, missing)) {
      assert.ok(!items.some((i) => i.id === id), "the oldest visitor ads made room");
    }
    for (const id of visitorIds.slice(missing)) {
      assert.ok(
        items.some((i) => i.id === id),
        "newer visitor ads stay",
      );
    }
    assert.ok(items.length <= LINE_CAP);
  });

  test("visitor ads older than the TTL are removed, fresh ones stay", async () => {
    const session = await signInDemo();
    const stale = await createAd(session, { name: "Old visitor ad" });
    const fresh = await createAd(session, { name: "Fresh visitor ad" });
    await app.prisma.lineItem.update({
      where: { id: stale },
      data: { createdAt: new Date(Date.now() - DEMO_VISITOR_AD_TTL_MS - 1000) },
    });
    const items = await mine(await signInDemo());
    assert.ok(!items.some((i) => i.id === stale));
    assert.ok(items.some((i) => i.id === fresh));
    // Its creative went with it
    assert.equal(
      await app.prisma.creative.count({ where: { ownerId: demoId } }),
      await app.prisma.lineItem.count({ where: { ownerId: demoId } }),
    );
  });

  test("a failing restore still signs in and is logged; the next sign-in restores", async () => {
    // The route logs through the request's child logger: count the warnings of every child
    const routeWarnings: { obj: unknown; msg: unknown }[] = [];
    const realChild = app.log.child.bind(app.log);
    const child = mock.method(app.log, "child", (...args: Parameters<typeof app.log.child>) => {
      const logger = realChild(...args);
      mock.method(logger, "warn", (obj: unknown, msg: unknown) => {
        routeWarnings.push({ obj, msg });
      });
      return logger;
    });
    const restore = stubQuery(app.prisma.lineItem, "findMany", () =>
      Promise.reject(new Error("db down")),
    );
    try {
      const res = await demoLogin();
      assert.equal(res.statusCode, 200);
      assert.ok(sessionOf(res).length > "token=".length, "a session cookie");
    } finally {
      restore();
      child.mock.restore();
    }
    const restoreWarnings = routeWarnings.filter(
      ({ obj, msg }) =>
        msg === "demo ads: restore failed, the sign-in goes on" &&
        obj instanceof Object &&
        "err" in obj &&
        obj.err instanceof Error &&
        obj.err.message === "db down",
    );
    assert.equal(restoreWarnings.length, 1, "the sign-in logged the failed restore");
    const warn = mock.method(app.log, "warn");
    try {
      const restoreFail = stubQuery(app.prisma.lineItem, "findMany", () =>
        Promise.reject(new Error("db down")),
      );
      try {
        await restoreDemoAdsForSignIn(app, demoId, app.log);
      } finally {
        restoreFail();
      }
      assert.equal(warn.mock.callCount(), 1);
    } finally {
      warn.mock.restore();
    }
    assert.equal(setNames(await mine(await signInDemo())).length, DEMO_ADS.length);
  });

  test("a hung restore cuts each sign-in at the bound; later ones join it until it ends", async () => {
    let release: (reason: Error) => void = () => {};
    let reads = 0;
    const warn = mock.method(app.log, "warn");
    const restoreHang = stubQuery(app.prisma.lineItem, "findMany", () => {
      reads++;
      return new Promise((_, reject) => {
        release = reject;
      });
    });
    try {
      await restoreDemoAdsForSignIn(app, demoId, app.log, SHORT_TIMEOUT_MS);
      await restoreDemoAdsForSignIn(app, demoId, app.log, SHORT_TIMEOUT_MS);
      assert.equal(warn.mock.callCount(), 2, "both sign-ins gave up at the bound");
      assert.equal(reads, 1, "the second joined the hung pass instead of starting another");
    } finally {
      restoreHang();
      warn.mock.restore();
    }
    release(new Error("db timeout"));
    await sleep(0);
    const outcome = await restoreDemoAds(app, demoId);
    assert.equal(outcome.created, DEMO_ADS.length, "the lock went with the ended pass");
  });

  test("a pass hung past its lease is replaced by a fresh one", async () => {
    let release: (reason: Error) => void = () => {};
    let reads = 0;
    const restoreHang = stubQuery(app.prisma.lineItem, "findMany", () => {
      reads++;
      return new Promise((_, reject) => {
        release = reject;
      });
    });
    const startedAt = Date.now();
    const at = (ms: number) => ({ now: () => startedAt + ms, timeoutMs: SHORT_TIMEOUT_MS });
    try {
      await assert.rejects(restoreDemoAds(app, demoId, at(0)), /timed out/);
      // Up to the lease's last moment a sign-in still joins the hung pass
      await assert.rejects(restoreDemoAds(app, demoId, at(DEMO_RESTORE_LEASE_MS)), /timed out/);
      assert.equal(reads, 1, "joined, not replaced, within the lease");
    } finally {
      restoreHang();
    }

    let creates = 0;
    const later = { now: () => startedAt + DEMO_RESTORE_LEASE_MS + 1 };
    const restoreCount = slowDown(app.prisma.lineItem, "create", SLOW_CREATE_MS, () => {
      creates++;
    });
    try {
      const fresh = restoreDemoAds(app, demoId, later);
      // The old pass ends while the fresh one runs: it must not release the fresh pass's lock
      release(new Error("db timeout"));
      await sleep(0);
      const joined = restoreDemoAds(app, demoId, later);
      const [a, b] = await Promise.all([fresh, joined]);
      assert.deepEqual(a, { created: DEMO_ADS.length, updated: 0, removed: 0 }, "a fresh pass ran");
      assert.deepEqual(b, a);
      assert.equal(creates, DEMO_ADS.length, "one pass created: the old pass kept off the lock");
    } finally {
      restoreCount();
      release(new Error("test over"));
    }
  });

  test("no demo account configured: 404 and nothing is created", async () => {
    const noDemo = await createTestAppWithEnv({ DEMO_ACCOUNT_EMAIL: "" });
    try {
      const res = await noDemo.inject({ method: "POST", url: "/api/auth/demo", payload: {} });
      assert.equal(res.statusCode, 404);
      assert.equal(await noDemo.prisma.lineItem.count(), 0);
    } finally {
      await closeTestApp(noDemo);
    }
  });

  test("a normal sign-in creates no sample ads for anyone", async () => {
    const visitor = await signInAs(app, VISITOR_EMAIL);
    assert.deepEqual(await mine(visitor), []);
    assert.equal(await app.prisma.lineItem.count(), 0);
  });

  test("a create request cannot set the internal active flag", async () => {
    const visitor = await signInAs(app, VISITOR_EMAIL);
    const res = await app.inject({
      method: "POST",
      url: "/api/adserver/line-items",
      headers: { cookie: visitor },
      payload: { name: "x", sizes: ["300x250"], adType: "banner", html: "<b>x</b>", active: false },
    });
    // The body schema strips unknown fields, so the ad is created with the default
    assert.equal(res.statusCode, 201, res.body);
    assert.deepEqual(
      (await mine(visitor)).map((i) => i.active),
      [true],
    );
  });

  test("served: demo ads win in a demo session, never for a guest; the paused one never", async () => {
    const operator = await signInAs(app, OPERATOR_EMAIL);
    const operatorAds = new Map<string, string>();
    for (const size of SITE_SIZES) {
      operatorAds.set(
        size,
        await createAd(operator, {
          name: `Operator ${size}`,
          sizes: [size],
          minCpm: OPERATOR_CPM,
          maxCpm: OPERATOR_CPM,
        }),
      );
    }
    const session = await signInDemo();
    const set = await mine(session);
    const idOf = (name?: string) => set.find((i) => i.name === name)?.id;
    const bid = (size: string, cookie?: string) =>
      app.inject({
        method: "GET",
        url: `/api/bid?size=${size}&type=banner`,
        ...(cookie ? { headers: { cookie } } : {}),
      });

    const leaderboard = await bid("728x90", session);
    assert.equal(leaderboard.statusCode, 200);
    assert.equal(
      (leaderboard.json() as { lineItemId: string }).lineItemId,
      idOf(byName("Velo Lane Bikes — city commuter").name),
    );

    // Same browser: the uid cookie stays, so a frequency cap would bite here
    let cookie = session;
    for (let i = 0; i < 5; i++) {
      const res = await bid("320x50", cookie);
      assert.equal(res.statusCode, 200);
      assert.equal((res.json() as { lineItemId: string }).lineItemId, idOf(PHONE?.name));
      const uid = res.cookies.find((c) => c.name === "uid");
      if (uid) cookie = `${session}; uid=${uid.value}`;
    }

    // The paused ad has the highest CPM of the 300x250 pair, so it would win if it were served
    const rectangle = await bid("300x250", session);
    assert.notEqual((rectangle.json() as { lineItemId: string }).lineItemId, idOf(PAUSED?.name));

    for (const size of SITE_SIZES) {
      const guest = await bid(size);
      assert.equal(guest.statusCode, 200);
      assert.equal((guest.json() as { lineItemId: string }).lineItemId, operatorAds.get(size));
    }
  });

  test("stored creatives are sanitised cards with no links, scripts or handlers", async () => {
    await signInDemo();
    const creatives = await app.prisma.creative.findMany({ where: { ownerId: demoId } });
    assert.equal(creatives.length, DEMO_ADS.length);
    for (const { html } of creatives) {
      assert.ok(html?.includes("style="));
      assert.ok(
        DEMO_ADS.some((a) => html?.includes(a.headline.replace("&", "&amp;"))),
        html ?? "",
      );
      assert.ok(!/<script|\son\w+=|http/i.test(html ?? ""), html ?? "");
    }
    const kettle = await app.prisma.lineItem.findFirst({
      where: { name: { startsWith: "Kettle" } },
    });
    assert.equal(kettle?.name, PAUSED?.name, "the name is stored as written");
  });
});

describe("demo set with caps below its size", () => {
  test("nothing is written and a warning is logged", async () => {
    const small = await createTestAppWithEnv({
      DEMO_ACCOUNT_EMAIL: DEMO_EMAIL,
      MAX_LINE_ITEMS_PER_USER: "3",
    });
    try {
      await createAccount(small, DEMO_EMAIL, "private-demo-password");
      const demo = await small.prisma.user.findUniqueOrThrow({ where: { email: DEMO_EMAIL } });
      const warn = mock.method(small.log, "warn");
      try {
        await restoreDemoAdsForSignIn(small, demo.id, small.log);
        assert.equal(warn.mock.callCount(), 1);
      } finally {
        warn.mock.restore();
      }
      const res = await small.inject({ method: "POST", url: "/api/auth/demo", payload: {} });
      assert.equal(res.statusCode, 200);
      assert.equal(await small.prisma.lineItem.count(), 0);
    } finally {
      await closeTestApp(small);
    }
  });
});
