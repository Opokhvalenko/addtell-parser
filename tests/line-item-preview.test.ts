import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { previewOf } from "../src/modules/adserver/creative-preview.js";
import { multipart, PNG_1X1 } from "./multipart.js";
import { clearFrequencyCounters, closeTestApp, createTestApp, signInAs } from "./setup.js";

/**
 * The owner's ad list shows a small preview of each creative: the public URL of a stored
 * image, or only the fact that it is HTML. The HTML body and the creative row never leave.
 */
const ALICE = "alice@example.com";
const BOB = "bob@example.com";
const UNKNOWN_ID = "6b1802fd907550d4f0e5efee";
const IMAGE_URL =
  /^\/api\/creative-images\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HTML_BODY = "<b>secret-markup</b>";

type Preview = { kind: string; url?: string };
type Item = { id: string; name: string; preview: Preview } & Record<string, unknown>;

let app: FastifyInstance;

const list = async (cookie: string): Promise<Item[]> => {
  const res = await app.inject({
    method: "GET",
    url: "/api/adserver/line-items",
    headers: { cookie },
  });
  assert.equal(res.statusCode, 200, res.body);
  return (res.json() as { items: Item[] }).items;
};

const patch = (cookie: string, id: string, active: boolean) =>
  app.inject({
    method: "PATCH",
    url: `/api/adserver/line-items/${id}`,
    headers: { cookie },
    payload: { active },
  });

async function createHtml(cookie: string, name: string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/adserver/line-items",
    headers: { cookie },
    payload: { name, sizes: ["300x250"], adType: "banner", html: HTML_BODY },
  });
  assert.equal(res.statusCode, 201, res.body);
  return (res.json() as { id: string }).id;
}

async function createImage(cookie: string, name: string): Promise<void> {
  const form = multipart(
    { name, sizes: "300x250", adType: "banner" },
    { name: "ad.png", type: "image/png", bytes: PNG_1X1 },
  );
  const res = await app.inject({
    method: "POST",
    url: "/api/ads/lineitems",
    headers: { ...form.headers, cookie },
    payload: form.payload,
  });
  assert.equal(res.statusCode, 201, res.body);
}

async function ownerId(email: string): Promise<string> {
  const user = await app.prisma.user.findUnique({ where: { email }, select: { id: true } });
  assert.ok(user);
  return user.id;
}

/** A line item over a creative written straight to the database (old or broken data). */
async function createRaw(
  email: string,
  name: string,
  creative: { url: string; mime: string; html?: string; ownerEmail?: string },
): Promise<string> {
  const { ownerEmail = email, ...fields } = creative;
  const stored = await app.prisma.creative.create({
    data: { ownerId: await ownerId(ownerEmail), filename: "", ...fields },
    select: { id: true },
  });
  return createRawItem(email, name, stored.id);
}

async function createRawItem(email: string, name: string, creativeId: string): Promise<string> {
  const item = await app.prisma.lineItem.create({
    data: { ownerId: await ownerId(email), name, creativeId, sizes: ["300x250"], adType: "banner" },
    select: { id: true },
  });
  return item.id;
}

const byName = (items: Item[], name: string): Item => {
  const item = items.find((i) => i.name === name);
  assert.ok(item, `no item ${name}`);
  return item;
};

/** No answer may carry the creative row or its HTML, at any depth. */
function assertNoCreativeLeak(body: string): void {
  const keys: string[] = [];
  JSON.parse(body, (key, value) => {
    keys.push(key);
    return value;
  });
  assert.ok(!keys.includes("html"), "html key");
  assert.ok(!keys.includes("creative"), "creative key");
  assert.ok(!body.includes("secret-markup"), "HTML body");
}

describe("previewOf", () => {
  // A fresh key per run, the form `creativeImageUrl` stores (version 4)
  const KEY = randomUUID();
  // Character positions in the 36-character UUID text: the version digit (always 4) and the
  // variant digit (8, 9, a or b)
  const VERSION_AT = 14;
  const VARIANT_AT = 19;
  const withCharAt = (at: number, char: string) => `${KEY.slice(0, at)}${char}${KEY.slice(at + 1)}`;
  const V1_KEY = withCharAt(VERSION_AT, "1");
  // An upper-case letter where the stored form is always lower case
  const UPPER_VARIANT_KEY = withCharAt(VARIANT_AT, "A");
  const IMAGE = `/api/creative-images/${KEY}`;

  test("a stored image wins over the MIME type", () => {
    assert.deepEqual(previewOf({ url: IMAGE, mime: "image/png" }), { kind: "image", url: IMAGE });
    assert.deepEqual(previewOf({ url: IMAGE, mime: "text/html" }), { kind: "image", url: IMAGE });
  });

  test("only a random-key image URL counts as an image", () => {
    for (const url of [
      "/api/creative-images/",
      `/api/creative-images/${KEY}/x`,
      `/api/creative-images/${UPPER_VARIANT_KEY}`,
      `/api/creative-images/${V1_KEY}`,
      `/api/creative-images/../${KEY}`,
      // Same length as the real prefix, so only the prefix check rejects it
      `/api/creative-image_/${KEY}`,
      `https://evil.example/api/creative-images/${KEY}`,
      "/uploads/old.png",
    ]) {
      assert.deepEqual(previewOf({ url, mime: "image/png" }), { kind: "none" }, url);
    }
  });

  test("HTML is recognised by its stored MIME type, exactly", () => {
    assert.deepEqual(previewOf({ url: "", mime: "text/html" }), { kind: "html" });
    for (const mime of ["TEXT/HTML", "text/html; charset=utf-8", "", "image/png"]) {
      assert.deepEqual(previewOf({ url: "", mime }), { kind: "none" }, mime);
    }
  });

  test("a missing creative shows nothing", () => {
    assert.deepEqual(previewOf(null), { kind: "none" });
  });
});

describe("line item preview", () => {
  let alice = "";
  let bob = "";

  before(async () => {
    app = await createTestApp();
    alice = await signInAs(app, ALICE);
    bob = await signInAs(app, BOB);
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

  test("a stored image shows its public URL", async () => {
    await createImage(alice, "image");
    const [item] = await list(alice);
    assert.equal(item?.preview.kind, "image");
    assert.match(item?.preview.url ?? "", IMAGE_URL);
    assert.deepEqual(Object.keys(item?.preview ?? {}).sort(), ["kind", "url"]);
  });

  test("an HTML creative shows only that it is HTML", async () => {
    await createHtml(alice, "html");
    const [item] = await list(alice);
    assert.deepEqual(item?.preview, { kind: "html" });
  });

  test("old disk images, empty URLs and broken rows show no preview, without failing the list", async () => {
    await createHtml(alice, "html");
    await createRaw(ALICE, "disk", { url: "/uploads/old.png", mime: "image/png" });
    await createRaw(ALICE, "empty", { url: "", mime: "image/png" });
    await createRaw(ALICE, "html without mime", { url: "", mime: "", html: HTML_BODY });
    await createRaw(ALICE, "other owner's creative", {
      url: "/api/creative-images/00000000-0000-4000-8000-000000000000",
      mime: "image/png",
      ownerEmail: BOB,
    });
    await createRawItem(ALICE, "creative gone", UNKNOWN_ID);

    const items = await list(alice);
    assert.equal(items.length, 6);
    assert.deepEqual(byName(items, "html").preview, { kind: "html" });
    for (const name of [
      "disk",
      "empty",
      "html without mime",
      "other owner's creative",
      "creative gone",
    ]) {
      assert.deepEqual(byName(items, name).preview, { kind: "none" }, name);
    }
  });

  test("every row of a mixed list has its own preview, in the usual order", async () => {
    await createHtml(alice, "first");
    await createImage(alice, "second");
    await createHtml(alice, "third");
    const items = await list(alice);
    assert.deepEqual(
      items.map((i) => [i.name, i.preview.kind]),
      [
        ["third", "html"],
        ["second", "image"],
        ["first", "html"],
      ],
    );
  });

  test("the PATCH answer carries the preview", async () => {
    const id = await createHtml(alice, "html");
    const res = await patch(alice, id, false);
    assert.equal(res.statusCode, 200, res.body);
    const item = res.json() as Item;
    assert.equal(item.active, false);
    assert.deepEqual(item.preview, { kind: "html" });

    await createImage(alice, "image");
    const image = byName(await list(alice), "image");
    const patched = await patch(alice, image.id, false);
    assert.equal(patched.statusCode, 200, patched.body);
    assert.deepEqual((patched.json() as Item).preview, image.preview);
  });

  test("items sharing one creative each get its preview", async () => {
    await createHtml(alice, "first");
    const shared = await app.prisma.creative.findFirst({ select: { id: true } });
    assert.ok(shared);
    await createRawItem(ALICE, "second", shared.id);
    const items = await list(alice);
    assert.deepEqual(
      items.map((i) => i.preview),
      [{ kind: "html" }, { kind: "html" }],
    );
  });

  test("PATCH of an item whose creative is gone answers 200 with no preview", async () => {
    const id = await createRawItem(ALICE, "creative gone", UNKNOWN_ID);
    const res = await patch(alice, id, false);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual((res.json() as Item).preview, { kind: "none" });
  });

  test("PATCH of another account's item is a 404 and changes nothing", async () => {
    const id = await createHtml(alice, "html");
    const res = await patch(bob, id, false);
    assert.equal(res.statusCode, 404);
    assert.ok(!res.body.includes("preview"));
    assert.equal(byName(await list(alice), "html").active, true);
  });

  test("no answer carries the creative row or its HTML", async () => {
    const id = await createHtml(alice, "html");
    await createImage(alice, "image");
    await createRaw(ALICE, "html without mime", { url: "", mime: "", html: HTML_BODY });

    const listed = await app.inject({
      method: "GET",
      url: "/api/adserver/line-items",
      headers: { cookie: alice },
    });
    assertNoCreativeLeak(listed.body);
    const patched = await patch(alice, id, true);
    assert.equal(patched.statusCode, 200);
    assertNoCreativeLeak(patched.body);
  });

  test("another account's list is empty: previews are per owner", async () => {
    await createHtml(alice, "html");
    await createImage(alice, "image");
    assert.deepEqual(await list(bob), []);
  });
});
