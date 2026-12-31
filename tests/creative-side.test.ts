import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { creativeImageUrl, MAX_CREATIVE_SIDE_PX } from "../src/modules/adserver/creative.js";
import { multipart, PNG_1X1, pngOfSides } from "./multipart.js";
import { clearFrequencyCounters, closeTestApp, createTestAppWithEnv, signInAs } from "./setup.js";

/**
 * A small file can name a huge picture, and every page that shows the ad pays for the
 * unpacked pixels. A new ad may not have a picture with a side over the limit; an ad stored
 * before the limit keeps working.
 */
const ALICE = "alice@example.com";
const DEMO = "demo@example.com";
const LINE_ITEM_CAP = 2;
const LIMIT = 2400;
const HUGE = 10_000;
const FILE_TEXT = "Creative must be at most 2400 px on each side";
const HTML_TEXT = "HTML has a picture over 2400 px on a side";

const OVER: Array<[string, Buffer]> = [
  ["too wide", pngOfSides(LIMIT + 1, 1)],
  ["too high", pngOfSides(1, LIMIT + 1)],
];
const AT_LIMIT = pngOfSides(LIMIT, LIMIT);

const dataUrl = (png: Buffer) => `data:image/png;base64,${png.toString("base64")}`;
const img = (src: string) => `<img src="${src}" alt="ad">`;

let app: FastifyInstance;
let alice = "";

const upload = (cookie: string, bytes: Buffer, fields: { creativeId?: string } = {}) => {
  const form = multipart(
    { name: "Ad", sizes: "300x250", adType: "banner", ...fields },
    { name: "ad.png", type: "image/png", bytes },
  );
  return app.inject({
    method: "POST",
    url: "/api/ads/lineitems",
    headers: { ...form.headers, cookie },
    payload: form.payload,
  });
};
const create = (cookie: string, body: { html: string } | { creativeId: string }) =>
  app.inject({
    method: "POST",
    url: "/api/adserver/line-items",
    headers: { cookie },
    payload: { name: "Ad", sizes: ["300x250"], adType: "banner", ...body },
  });
const get = (url: string, cookie?: string) =>
  app.inject({ method: "GET", url, ...(cookie ? { headers: { cookie } } : {}) });

type Answer = { statusCode: number; body: string; json: () => unknown };

function assertRefused(res: Answer, text: string, name?: string): void {
  assert.equal(res.statusCode, 400, name ?? res.body);
  assert.equal((res.json() as { error?: string }).error, text, name);
}

async function assertNothingStored(): Promise<void> {
  assert.equal(await app.prisma.lineItem.count(), 0);
  assert.equal(await app.prisma.creative.count(), 0);
  assert.equal(await app.prisma.creativeImage.count(), 0);
}

const lineItemIds = async () =>
  (await app.prisma.lineItem.findMany({ select: { id: true } })).map((r) => r.id).sort();

type StoredCreative = { url: string; mime: string; html?: string; image?: Buffer };

/** An ad written straight to the database, as one stored before the limit. */
async function storedAd(fields: StoredCreative) {
  const { image, ...creative } = fields;
  const user = await app.prisma.user.findUnique({ where: { email: ALICE }, select: { id: true } });
  assert.ok(user, "no user");
  const key = creative.url.slice(creativeImageUrl("").length);
  const bytes = image && {
    image: {
      create: { key, mime: creative.mime, size: image.length, data: new Uint8Array(image) },
    },
  };
  const { id: creativeId } = await app.prisma.creative.create({
    data: { ownerId: user.id, filename: "", width: HUGE, height: HUGE, ...creative, ...bytes },
    select: { id: true },
  });
  const { id } = await app.prisma.lineItem.create({
    data: { ownerId: user.id, name: "Old", creativeId, sizes: ["300x250"], adType: "banner" },
    select: { id: true },
  });
  return { id, creativeId };
}

/** The bid shows `part`, the ad can be paused and resumed, and its creative used again. */
async function assertAdWorks(ad: { id: string; creativeId: string }, part: string): Promise<void> {
  const list = await get("/api/adserver/line-items", alice);
  assert.equal(list.statusCode, 200, list.body);
  assert.ok(list.body.includes(ad.id), "the list has the ad");

  const bid = await get("/api/bid?size=300x250&type=banner");
  assert.equal(bid.statusCode, 200, bid.body);
  assert.ok((bid.json() as { adm: string }).adm.includes(part), "the bid has the picture");

  for (const active of [false, true]) {
    const res = await app.inject({
      method: "PATCH",
      url: `/api/adserver/line-items/${ad.id}`,
      headers: { cookie: alice },
      payload: { active },
    });
    assert.equal(res.statusCode, 200, res.body);
  }

  const again = await create(alice, { creativeId: ad.creativeId });
  assert.equal(again.statusCode, 201, again.body);
}

describe("the sides of an ad's picture", () => {
  before(async () => {
    app = await createTestAppWithEnv({
      DEMO_ACCOUNT_EMAIL: DEMO,
      PUBLIC_AD_OWNER_EMAILS: ALICE,
      MAX_LINE_ITEMS_PER_USER: String(LINE_ITEM_CAP),
    });
    alice = await signInAs(app, ALICE);
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await clearFrequencyCounters(app);
    await app.prisma.lineItem.deleteMany();
    await app.prisma.creativeImage.deleteMany();
    await app.prisma.creative.deleteMany();
  });

  test("the limit is 2400 px", () => {
    assert.equal(MAX_CREATIVE_SIDE_PX, LIMIT);
  });

  test("a file at the limit is stored with its size", async () => {
    const res = await upload(alice, AT_LIMIT);
    assert.equal(res.statusCode, 201, res.body);
    const creative = await app.prisma.creative.findFirst({ select: { width: true, height: true } });
    assert.deepEqual(creative, { width: LIMIT, height: LIMIT });
  });

  test("a picture at the limit in the HTML is stored", async () => {
    const res = await create(alice, { html: img(dataUrl(AT_LIMIT)) });
    assert.equal(res.statusCode, 201, res.body);
    const creative = await app.prisma.creative.findFirst({ select: { html: true } });
    assert.ok(creative?.html?.includes(dataUrl(AT_LIMIT)), "the picture is kept");
  });

  for (const [name, png] of OVER) {
    test(`a file ${name} is a 400 and nothing is stored`, async () => {
      assertRefused(await upload(alice, png), FILE_TEXT);
      await assertNothingStored();
    });

    test(`a picture ${name} in the HTML is a 400 and nothing is stored`, async () => {
      assertRefused(await create(alice, { html: img(dataUrl(png)) }), HTML_TEXT);
      await assertNothingStored();
    });
  }

  const huge = pngOfSides(HUGE, HUGE);
  const base64 = huge.toString("base64");
  const hidden: Array<[string, string]> = [
    ["second in the markup", `${img(dataUrl(PNG_1X1))}<p>${img(dataUrl(huge))}</p>`],
    ["after an https picture", `${img("https://cdn.test/a.png")}${img(dataUrl(huge))}`],
    ["in capitals", img(`DATA:IMAGE/PNG;BASE64,${base64}`)],
    ["after a space", img(` ${dataUrl(huge)}`)],
    // The size is read from the bytes, whatever type the address names
    ...["jpg", "jpeg", "gif", "webp"].map((type): [string, string] => [
      `named ${type}`,
      img(`data:image/${type};base64,${base64}`),
    ]),
  ];
  for (const [name, html] of hidden) {
    test(`a huge picture ${name} is a 400`, async () => {
      assertRefused(await create(alice, { html }), HTML_TEXT, name);
      await assertNothingStored();
    });
  }

  for (const src of ["data:image/png;base64,AAAA", "https://cdn.test/a.png"]) {
    test(`a picture the server cannot read is accepted as before: ${src}`, async () => {
      const res = await create(alice, { html: img(src) });
      assert.equal(res.statusCode, 201, res.body);
    });
  }

  test("a file that is no picture keeps its own text", async () => {
    assertRefused(
      await upload(alice, Buffer.from("%PDF-1.4 not an image")),
      "Creative must be a PNG, JPEG, GIF or WebP image",
    );
  });

  test("a full demo account gets the 400 and keeps all its ads", async () => {
    const demo = await signInAs(app, DEMO);
    // Signing in may add demo ads: start from exactly the cap
    await app.prisma.lineItem.deleteMany();
    for (let i = 0; i < LINE_ITEM_CAP; i += 1) {
      const res = await create(demo, { html: `<b>ad ${i}</b>` });
      assert.equal(res.statusCode, 201, res.body);
    }
    const before = await lineItemIds();
    assert.equal(before.length, LINE_ITEM_CAP);
    assertRefused(await upload(demo, huge), FILE_TEXT);
    assert.deepEqual(await lineItemIds(), before, "after the file");
    assertRefused(await create(demo, { html: img(dataUrl(huge)) }), HTML_TEXT);
    assert.deepEqual(await lineItemIds(), before, "after the HTML");
  });

  test("a huge file next to an existing creativeId is ignored, as any file there", async () => {
    assert.equal((await create(alice, { html: "<b>ad</b>" })).statusCode, 201);
    const creative = await app.prisma.creative.findFirst({ select: { id: true } });
    assert.ok(creative, "no creative");
    const res = await upload(alice, huge, { creativeId: creative.id });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(await app.prisma.creative.count(), 1);
  });

  test("an ad stored earlier with a huge file keeps working", async () => {
    const url = creativeImageUrl(randomUUID());
    const ad = await storedAd({ url, mime: "image/png", image: huge });
    await assertAdWorks(ad, url);
    const picture = await get(url);
    assert.equal(picture.statusCode, 200);
    assert.deepEqual(picture.rawPayload, huge);
  });

  test("an ad stored earlier with a huge picture in its HTML keeps working", async () => {
    const html = img(dataUrl(huge));
    const ad = await storedAd({ url: "", mime: "text/html", html });
    await assertAdWorks(ad, dataUrl(huge));
    const preview = await get(`/api/adserver/line-items/${ad.id}/preview`, alice);
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal((preview.json() as { html: string }).html, html);
  });
});
