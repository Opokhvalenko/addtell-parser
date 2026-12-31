import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import {
  clearFrequencyCounters,
  closeTestApp,
  createTestAppWithEnv,
  frequencyCounters,
  signInAs,
  throughRender,
} from "./setup.js";

/**
 * `GET /api/adserver/line-items/:id/preview`: an owner sees the markup of their own HTML ad.
 * Looking counts nowhere, and nobody else learns that the ad exists.
 */
const ALICE = "alice@example.com";
const BOB = "bob@example.com";
const UNKNOWN_ID = "6b1802fd907550d4f0e5efee";
const NOT_FOUND = { error: "Line item not found", statusCode: 404 };
const HTML = '<a href="https://shop.example/?a=1&amp;b=2">Buy <b>now</b></a>';
const PREVIEWS_PER_MINUTE = 120;
/** Previews one My ads page may ask for at once. */
const FULL_LIST = 20;
const VISITOR = "93.184.216.34";
const OTHER_VISITOR = "93.184.216.35";

type AdFields = { sizes?: string[]; frequencyPerDay?: number; html?: string };

let app: FastifyInstance;
let alice = "";
let bob = "";

const pathOf = (id: string) => `/api/adserver/line-items/${id}/preview`;
const get = (url: string, cookie?: string) =>
  app.inject({ method: "GET", url, ...(cookie ? { headers: { cookie } } : {}) });
const preview = (id: string, cookie?: string) => get(pathOf(id), cookie);
const getFrom = (visitor: string, url: string, cookie: string) => {
  const { remoteAddress, headers } = throughRender(visitor);
  return app.inject({ method: "GET", url, remoteAddress, headers: { ...headers, cookie } });
};

async function createAd(cookie: string, fields: AdFields = {}): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/adserver/line-items",
    headers: { cookie },
    payload: { name: "Ad", sizes: ["300x250"], adType: "banner", html: HTML, ...fields },
  });
  assert.equal(res.statusCode, 201, res.body);
  return (res.json() as { id: string }).id;
}

async function userId(email: string): Promise<string> {
  const user = await app.prisma.user.findUnique({ where: { email }, select: { id: true } });
  assert.ok(user, `no user ${email}`);
  return user.id;
}

type RawCreative = { html?: string; url?: string; mime?: string };

/** A creative written straight to the database: data the API would refuse to create. */
async function rawCreative(email: string, fields: RawCreative): Promise<string> {
  const stored = await app.prisma.creative.create({
    data: { ownerId: await userId(email), filename: "", url: "", mime: "text/html", ...fields },
    select: { id: true },
  });
  return stored.id;
}

async function rawLineItem(email: string, creativeId: string): Promise<string> {
  const item = await app.prisma.lineItem.create({
    data: {
      ownerId: await userId(email),
      name: "Raw",
      creativeId,
      sizes: ["300x250"],
      adType: "banner",
    },
    select: { id: true },
  });
  return item.id;
}

async function assertNotFound(id: string, cookie: string, why: string): Promise<void> {
  const res = await preview(id, cookie);
  assert.equal(res.statusCode, 404, why);
  assert.deepEqual(res.json(), NOT_FOUND, why);
  assert.match(String(res.headers["cache-control"]), /no-store/, why);
}

describe("preview of an own HTML ad", () => {
  before(async () => {
    app = await createTestAppWithEnv({ PUBLIC_AD_OWNER_EMAILS: ALICE });
    alice = await signInAs(app, ALICE);
    bob = await signInAs(app, BOB);
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await clearFrequencyCounters(app);
    await app.prisma.analyticsEvent.deleteMany();
    await app.prisma.lineItem.deleteMany();
    await app.prisma.creative.deleteMany();
  });

  test("the owner gets the markup and size of the bid, as JSON nobody may store", async () => {
    const id = await createAd(alice);
    const res = await preview(id, alice);
    assert.equal(res.statusCode, 200, res.body);
    const bid = (await get("/api/bid?size=300x250&type=banner")).json() as Record<string, unknown>;
    assert.equal(bid.lineItemId, id);
    assert.deepEqual(res.json(), { html: bid.adm, w: 300, h: 250 });
    assert.match(String(res.headers["content-type"]), /^application\/json/);
    assert.match(String(res.headers["cache-control"]), /no-store/);
    assert.equal(res.headers["x-content-type-options"], "nosniff");
  });

  test("an oddly written address of the route is not stored either", async () => {
    const id = await createAd(alice);
    const res = await get(pathOf(id).replace("/api/", "/%61pi/"), alice);
    assert.equal(res.statusCode, 200, res.body);
    assert.match(String(res.headers["cache-control"]), /no-store/);
  });

  test("the size is the ad's first slot size, not the size of its creative", async () => {
    const id = await createAd(alice, { sizes: ["728x90", "300x250"] });
    await app.prisma.creative.updateMany({ data: { width: 11, height: 22 } });
    const { w, h } = (await preview(id, alice)).json() as { w: number; h: number };
    assert.deepEqual({ w, h }, { w: 728, h: 90 });
  });

  test("a paused ad can still be looked at", async () => {
    const id = await createAd(alice);
    await app.prisma.lineItem.updateMany({ data: { active: false } });
    assert.equal((await preview(id, alice)).statusCode, 200);
  });

  test("no session, a broken one and an expired one are a 401 without the markup", async () => {
    const id = await createAd(alice);
    const exp = Math.floor(Date.now() / 1000) - 60;
    const claims = { id: await userId(ALICE), email: ALICE, tokenType: "access", exp };
    const expired = `token=${app.signCookie(app.jwt.sign(claims))}`;
    for (const cookie of [undefined, "token=broken", expired]) {
      const res = await preview(id, cookie);
      assert.equal(res.statusCode, 401, cookie);
      assert.ok(!res.body.includes("shop.example"), "no markup");
    }
  });

  test("whatever is not an own HTML ad is one and the same 404", async () => {
    const ad = await createAd(alice);
    await assertNotFound(ad, bob, "another owner's ad");
    await assertNotFound(UNKNOWN_ID, alice, "unknown id");
    await assertNotFound("not-an-id", alice, "malformed id");
    await assertNotFound("a".repeat(80), alice, "80 characters");

    const picture = await rawCreative(ALICE, {
      url: "/api/creative-images/00000000-0000-4000-8000-000000000000",
      mime: "image/png",
    });
    await assertNotFound(await rawLineItem(ALICE, picture), alice, "a picture ad");
    await assertNotFound(await rawLineItem(ALICE, UNKNOWN_ID), alice, "the creative is gone");
  });

  test("the ad and its creative must both belong to the caller", async () => {
    const bobs = await rawCreative(BOB, { html: "<b>bob</b>" });
    const mixed = await rawLineItem(ALICE, bobs);
    await assertNotFound(mixed, alice, "own ad over another owner's creative");
    await assertNotFound(mixed, bob, "another owner's ad over an own creative");
  });

  test("looking at an ad with a cap of 1 does not use it up", async () => {
    const id = await createAd(alice, { frequencyPerDay: 1 });
    for (let i = 0; i < 5; i++) assert.equal((await preview(id, alice)).statusCode, 200);
    assert.deepEqual(await frequencyCounters(app), [], "no view counted, for any visitor");
    assert.equal(await app.prisma.analyticsEvent.count(), 0, "no Stats event");

    const first = await get("/api/bid?size=300x250&type=banner");
    assert.equal(first.statusCode, 200, "the ad is still served");
    const uid = first.cookies.find((c) => c.name === "uid");
    assert.ok(uid, "the bid route sets a uid cookie");
    const second = await get("/api/bid?size=300x250&type=banner", `uid=${uid.value}`);
    assert.equal(second.statusCode, 204, "the cap itself works");
  });

  test("the list and the PATCH answer carry no markup", async () => {
    const id = await createAd(alice);
    const patched = await app.inject({
      method: "PATCH",
      url: `/api/adserver/line-items/${id}`,
      headers: { cookie: alice },
      payload: { active: true },
    });
    assert.equal(patched.statusCode, 200, patched.body);
    for (const res of [await get("/api/adserver/line-items", alice), patched]) {
      assert.ok(!res.body.includes("shop.example"), "no markup");
      assert.ok(!res.body.includes('"html":'), "no html field");
    }
  });

  test("a full list of previews fits its own limit and spends no other", async () => {
    const id = await createAd(alice);
    const listLeft = async () => {
      const res = await getFrom(VISITOR, "/api/adserver/line-items", alice);
      return Number(res.headers["x-ratelimit-remaining"]);
    };
    const leftAtStart = await listLeft();
    for (let i = 0; i < FULL_LIST; i++) {
      assert.equal((await getFrom(VISITOR, pathOf(id), alice)).statusCode, 200, `preview ${i}`);
    }
    assert.equal(await listLeft(), leftAtStart - 1, "only the list's own request");

    for (let i = FULL_LIST; i < PREVIEWS_PER_MINUTE; i++) {
      assert.equal((await getFrom(VISITOR, pathOf(id), alice)).statusCode, 200, `preview ${i}`);
    }
    const over = await getFrom(VISITOR, pathOf(id), alice);
    assert.equal(over.statusCode, 429);
    assert.match(String(over.headers["cache-control"]), /no-store/);
    assert.equal((await getFrom(OTHER_VISITOR, pathOf(id), alice)).statusCode, 200);
  });

  test("HEAD has no route, so it is no second counter", async () => {
    const id = await createAd(alice);
    const res = await app.inject({ method: "HEAD", url: pathOf(id), headers: { cookie: alice } });
    assert.equal(res.statusCode, 404);
  });
});
