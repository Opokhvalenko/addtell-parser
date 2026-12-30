import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { DEMO_ADS } from "../src/modules/adserver/demo-ads.js";
import { multipart, pngOfSize } from "./multipart.js";
import { closeTestApp, createTestApp, createTestAppWithEnv, signInAs, stubQuery } from "./setup.js";

const DEMO_EMAIL = "demo@example.com";
/** Below the sample set of the demo account, so its own ads alone fill the storage. */
const STORED_CAP = 3;
/** Room for the sample set and one visitor's ad. */
const OWN_CAP = DEMO_ADS.length + 1;
const PICTURE_BYTES = 1024;

describe("the common cap on stored creatives (ABE-R69)", () => {
  let app: FastifyInstance;
  let alice = "";
  let aliceId = "";
  let bob = "";

  const createHtml = (cookie: string, body: Record<string, unknown> = { html: "<b>ad</b>" }) =>
    app.inject({
      method: "POST",
      url: "/api/adserver/line-items",
      headers: { cookie },
      payload: { name: "ad", sizes: ["300x250"], adType: "banner", ...body },
    });

  const createPicture = (cookie: string) => {
    const form = multipart(
      { name: "picture", sizes: "300x250", adType: "banner" },
      { name: "a.png", type: "image/png", bytes: pngOfSize(PICTURE_BYTES) },
    );
    return app.inject({
      method: "POST",
      url: "/api/ads/lineitems",
      headers: { ...form.headers, cookie },
      payload: form.payload,
    });
  };

  const stored = async () => ({
    ads: await app.prisma.lineItem.count(),
    creatives: await app.prisma.creative.count(),
    pictures: await app.prisma.creativeImage.count(),
  });

  /** Two accounts fill the storage: two HTML ads and a picture. */
  async function fillStorage(): Promise<void> {
    assert.equal((await createHtml(alice)).statusCode, 201);
    assert.equal((await createPicture(alice)).statusCode, 201);
    assert.equal((await createHtml(bob)).statusCode, 201);
  }

  async function signInDemo(): Promise<string> {
    const res = await app.inject({ method: "POST", url: "/api/auth/demo", payload: {} });
    assert.equal(res.statusCode, 200);
    return `token=${res.cookies.find((c) => c.name === "token")?.value ?? ""}`;
  }

  async function namesOf(cookie: string): Promise<string[]> {
    const res = await app.inject({ url: "/api/adserver/line-items", headers: { cookie } });
    return (res.json() as { items: { name: string }[] }).items.map((item) => item.name);
  }

  before(async () => {
    app = await createTestAppWithEnv({
      DEMO_ACCOUNT_EMAIL: DEMO_EMAIL,
      MAX_STORED_CREATIVES: String(STORED_CAP),
      MAX_LINE_ITEMS_PER_USER: String(OWN_CAP),
      MAX_CREATIVES_PER_USER: String(OWN_CAP),
      AD_CREATE_RATE_LIMIT_MAX: "1000",
    });
    alice = await signInAs(app, "alice@example.com");
    bob = await signInAs(app, "bob@example.com");
    const user = await app.prisma.user.findUniqueOrThrow({ where: { email: "alice@example.com" } });
    aliceId = user.id;
    await signInAs(app, DEMO_EMAIL);
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.lineItem.deleteMany();
    await app.prisma.creativeImage.deleteMany();
    await app.prisma.creative.deleteMany();
  });

  test("the last free place is given; past it a picture and an HTML ad get 503, nothing is left behind", async () => {
    await fillStorage();
    const full = { ads: STORED_CAP, creatives: STORED_CAP, pictures: 1 };
    assert.deepEqual(await stored(), full);

    // Bob has one ad of his own: it is the common cap that refuses
    assert.equal((await createPicture(bob)).statusCode, 503);
    assert.equal((await createHtml(bob)).statusCode, 503);
    assert.deepEqual(await stored(), full);
  });

  test("a deleted ad makes room for anyone", async () => {
    await fillStorage();
    const own = await app.prisma.lineItem.findFirstOrThrow({ where: { ownerId: aliceId } });
    const removed = await app.inject({
      method: "DELETE",
      url: `/api/adserver/line-items/${own.id}`,
      headers: { cookie: alice },
    });
    assert.equal(removed.statusCode, 204);
    assert.equal((await createHtml(bob)).statusCode, 201);
    assert.equal((await createHtml(bob)).statusCode, 503);
  });

  test("pictures left by a delete in the database itself still count", async () => {
    for (let i = 0; i < STORED_CAP; i++) {
      assert.equal((await createPicture(alice)).statusCode, 201);
    }
    // As in Atlas or mongosh: the cascade to the picture is Prisma's, MongoDB has none
    for (const collection of ["LineItem", "Creative"]) {
      await app.prisma.$runCommandRaw({ delete: collection, deletes: [{ q: {}, limit: 0 }] });
    }
    assert.deepEqual(await stored(), { ads: 0, creatives: 0, pictures: STORED_CAP });
    assert.equal((await createPicture(alice)).statusCode, 503);
    assert.equal((await createHtml(bob)).statusCode, 503);
  });

  test("an ad that reuses a stored creative needs no room", async () => {
    await fillStorage();
    const creative = await app.prisma.creative.findFirstOrThrow({
      where: { ownerId: aliceId, mime: "text/html" },
    });
    assert.equal((await createHtml(alice, { creativeId: creative.id })).statusCode, 201);
  });

  test("an account at its own cap still gets its own 409", async () => {
    await app.prisma.creative.createMany({
      data: Array.from({ length: OWN_CAP }, () => ({
        ownerId: aliceId,
        filename: "",
        url: "",
        mime: "text/html",
        html: "<b>a</b>",
        width: 300,
        height: 250,
      })),
    });
    assert.equal((await createHtml(alice)).statusCode, 409);
  });

  test("the demo account keeps working while the storage is full, within its own cap", async () => {
    await fillStorage();
    const demo = await signInDemo();
    assert.equal((await namesOf(demo)).length, DEMO_ADS.length);
    // The second one is past the demo's own cap: its oldest ad makes room, as before
    for (const name of ["first", "second"]) {
      assert.equal((await createHtml(demo, { name, html: "<b>v</b>" })).statusCode, 201, name);
    }
    const names = await namesOf(demo);
    assert.equal(names.length, OWN_CAP);
    assert.deepEqual(names.slice(0, 2), ["second", "first"]);
  });

  test("deleted sample ads come back at the next demo sign-in while the storage is full", async () => {
    await fillStorage();
    await signInDemo();
    const demoUser = await app.prisma.user.findUniqueOrThrow({ where: { email: DEMO_EMAIL } });
    await app.prisma.lineItem.deleteMany({ where: { ownerId: demoUser.id } });
    await app.prisma.creative.deleteMany({ where: { ownerId: demoUser.id } });
    assert.deepEqual(
      (await namesOf(await signInDemo())).sort(),
      DEMO_ADS.map((ad) => ad.name).sort(),
    );
  });

  test("a count that fails refuses the ad", async () => {
    const restore = stubQuery(app.prisma, "$runCommandRaw", () =>
      Promise.reject(new Error("count failed")),
    );
    try {
      assert.equal((await createHtml(alice)).statusCode, 500);
      assert.equal((await createPicture(alice)).statusCode, 500);
    } finally {
      restore();
    }
    assert.deepEqual(await stored(), { ads: 0, creatives: 0, pictures: 0 });
  });
});

describe("MAX_STORED_CREATIVES", () => {
  test("1000 by default", async () => {
    const app = await createTestApp();
    try {
      assert.equal(app.config.MAX_STORED_CREATIVES, 1000);
    } finally {
      await closeTestApp(app);
    }
  });

  test("above 1500 the server does not start", async () => {
    await assert.rejects(
      createTestAppWithEnv({ MAX_STORED_CREATIVES: "1501" }),
      /MAX_STORED_CREATIVES/,
    );
  });
});
