import { strict as assert } from "node:assert";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { multipart, PNG_1X1, pngOfSize } from "./multipart.js";
import { clearFrequencyCounters, closeTestApp, createTestApp, signInAs } from "./setup.js";

/**
 * Uploaded images live in the database, not on the free host's disk (wiped on every deploy),
 * and are served by a public route under a random key.
 */
const IMAGE_LIMIT = 200 * 1024;
const IMAGE_URL =
  /^\/api\/creative-images\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OLD_UPLOADS = join(process.cwd(), "uploads");

/** Every file under the old uploads folder (a developer machine may still have one). */
function oldUploadFiles(): string[] {
  if (!existsSync(OLD_UPLOADS)) return [];
  return readdirSync(OLD_UPLOADS, { recursive: true, encoding: "utf8" }).sort();
}

let app: FastifyInstance;

const upload = (target: FastifyInstance, cookie: string, bytes: Buffer, fields = {}) => {
  const form = multipart(
    { name: "Image ad", sizes: "300x250", adType: "banner", ...fields },
    { name: "ad.png", type: "image/png", bytes },
  );
  return target.inject({
    method: "POST",
    url: "/api/ads/lineitems",
    headers: { ...form.headers, cookie },
    payload: form.payload,
  });
};

const getImage = (target: FastifyInstance, url: string) => target.inject({ method: "GET", url });

async function storedImageUrl(target: FastifyInstance): Promise<string> {
  const creative = await target.prisma.creative.findFirst({ select: { url: true } });
  return creative?.url ?? "";
}

describe("creative images", () => {
  let alice = "";
  let bob = "";

  before(async () => {
    app = await createTestApp();
    alice = await signInAs(app, "alice@example.com");
    bob = await signInAs(app, "bob@example.com");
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

  test("an upload is stored in the database under a random key, never as a file", async () => {
    const filesBefore = oldUploadFiles();
    const res = await upload(app, alice, PNG_1X1);
    assert.equal(res.statusCode, 201, res.body);

    const creative = await app.prisma.creative.findFirst({ include: { image: true } });
    assert.match(creative?.url ?? "", IMAGE_URL);
    assert.equal(creative?.image?.mime, "image/png");
    assert.equal(creative?.image?.size, PNG_1X1.length);
    assert.equal(creative?.url, `/api/creative-images/${creative?.image?.key}`);
    assert.deepEqual(oldUploadFiles(), filesBefore, "nothing is written to disk");
  });

  test("anyone can fetch the image: the same bytes with safe, cacheable headers", async () => {
    await upload(app, alice, PNG_1X1);
    const url = await storedImageUrl(app);
    const res = await getImage(app, url);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.rawPayload, PNG_1X1);
    assert.equal(res.headers["content-type"], "image/png");
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.match(String(res.headers["content-security-policy"]), /sandbox/);
    assert.equal(res.headers["cache-control"], "public, max-age=86400");
    assert.equal(res.headers.pragma, undefined);
    assert.equal(res.headers.expires, undefined);
    // The ad is drawn in a sandboxed frame (an opaque origin): same-origin would block it
    assert.equal(res.headers["cross-origin-resource-policy"], "cross-origin");

    // One URL per image: the same key in upper case is not an alias
    const upper = await getImage(
      app,
      url.replace(/[0-9a-f-]+$/, (key) => key.toUpperCase()),
    );
    assert.equal(upper.statusCode, 404);
  });

  test("other API routes keep no-store and same-origin", async () => {
    const res = await app.inject({ method: "GET", url: "/api/health" });
    assert.match(String(res.headers["cache-control"]), /no-store/);
    assert.equal(res.headers["cross-origin-resource-policy"], "same-origin");
    // An address no route matches is still an API answer
    const unknown = await app.inject({ method: "GET", url: "/api/no-such-route" });
    assert.equal(unknown.statusCode, 404);
    assert.match(String(unknown.headers["cache-control"]), /no-store/);
  });

  test("the image survives a restart without any uploads folder", async () => {
    await upload(app, alice, PNG_1X1);
    const url = await storedImageUrl(app);

    // A redeploy on the free host: a new process, an empty disk
    const restarted = await createTestAppKeepingData();
    try {
      const res = await getImage(restarted, url);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.rawPayload, PNG_1X1);
    } finally {
      await restarted.close();
    }
  });

  test("an unknown or malformed key is the same 404", async () => {
    const keys = [
      "6b1802fd-9075-40d4-a0e5-efee6b1802fd",
      "6b1802fd907550d4f0e5efee",
      "..%2F..%2Fetc%2Fpasswd",
      "x".repeat(99),
    ];
    for (const key of keys) {
      const res = await getImage(app, `/api/creative-images/${key}`);
      assert.equal(res.statusCode, 404, key);
      assert.equal(res.json<{ error: string }>().error, "Image not found", key);
      // Only a found image is cacheable; an error keeps the API default (no-store)
      assert.match(String(res.headers["cache-control"]), /no-store/, key);
    }
    // Longer than Fastify's 100-character parameter limit: refused before the handler runs
    const tooLong = await getImage(app, `/api/creative-images/${"x".repeat(1000)}`);
    assert.equal(tooLong.statusCode, 414);
  });

  test("the size limit: exactly 200 KB is stored, one byte more is 413 with nothing stored", async () => {
    assert.equal((await upload(app, alice, pngOfSize(IMAGE_LIMIT))).statusCode, 201);
    assert.equal((await upload(app, alice, pngOfSize(IMAGE_LIMIT + 1))).statusCode, 413);
    assert.equal(await app.prisma.creative.count(), 1);
    assert.equal(await app.prisma.creativeImage.count(), 1);
  });

  test("a 2 MB body is refused with 413", async () => {
    const res = await upload(app, alice, pngOfSize(2 * 1024 * 1024));
    assert.equal(res.statusCode, 413);
    assert.equal(await app.prisma.creativeImage.count(), 0);
  });

  test("the bid points the ad at the image route", async () => {
    await upload(app, alice, PNG_1X1);
    const url = await storedImageUrl(app);
    const res = await app.inject({
      method: "GET",
      url: "/api/bid?size=300x250&type=banner",
      headers: { cookie: alice },
    });
    assert.equal(res.statusCode, 200);
    assert.ok(res.json<{ adm: string }>().adm.includes(`src="${url}"`));
  });

  test("an old disk-image ad is never bid; a valid one of the same size still wins", async () => {
    const owner = await app.prisma.user.findFirstOrThrow({ where: { email: "alice@example.com" } });
    const old = await app.prisma.creative.create({
      data: {
        ownerId: owner.id,
        filename: "gone.png",
        url: "/uploads/creatives/gone.png",
        mime: "image/png",
      },
    });
    await app.prisma.lineItem.create({
      data: {
        ownerId: owner.id,
        name: "Old",
        creativeId: old.id,
        sizes: ["300x250"],
        adType: "banner",
        geo: [],
        maxCpm: 50,
        active: true,
      },
    });
    const bid = () =>
      app.inject({
        method: "GET",
        url: "/api/bid?size=300x250&type=banner",
        headers: { cookie: alice },
      });

    assert.equal((await bid()).statusCode, 204, "only the old ad: nothing to show");

    await upload(app, alice, PNG_1X1, { maxCpm: "1" });
    const res = await bid();
    assert.equal(res.statusCode, 200);
    assert.ok(res.json<{ adm: string }>().adm.includes("/api/creative-images/"));
  });

  test("deleting the ad deletes its image; someone else cannot", async () => {
    const created = await upload(app, alice, PNG_1X1);
    const { id } = created.json<{ id: string }>();
    const url = await storedImageUrl(app);

    const byBob = await app.inject({
      method: "DELETE",
      url: `/api/adserver/line-items/${id}`,
      headers: { cookie: bob },
    });
    assert.equal(byBob.statusCode, 404);
    assert.equal((await getImage(app, url)).statusCode, 200);

    const byAlice = await app.inject({
      method: "DELETE",
      url: `/api/adserver/line-items/${id}`,
      headers: { cookie: alice },
    });
    assert.equal(byAlice.statusCode, 204);
    assert.equal(await app.prisma.creativeImage.count(), 0);
    assert.equal((await getImage(app, url)).statusCode, 404);
  });

  test("an HTML ad has no image row; reusing an image creative stores no second copy", async () => {
    assert.equal((await upload(app, alice, PNG_1X1)).statusCode, 201);
    const imageCreative = await app.prisma.creative.findFirstOrThrow({ select: { id: true } });
    const reuse = await app.inject({
      method: "POST",
      url: "/api/adserver/line-items",
      headers: { cookie: alice },
      payload: {
        name: "Reuse",
        sizes: ["300x250"],
        adType: "banner",
        geo: [],
        creativeId: imageCreative.id,
      },
    });
    assert.equal(reuse.statusCode, 201, reuse.body);
    const html = await app.inject({
      method: "POST",
      url: "/api/adserver/line-items",
      headers: { cookie: alice },
      payload: { name: "Text", sizes: ["300x250"], adType: "banner", geo: [], html: "<b>ad</b>" },
    });
    assert.equal(html.statusCode, 201, html.body);
    assert.equal(await app.prisma.creative.count(), 2);
    assert.equal(await app.prisma.creativeImage.count(), 1);
  });

  test("parallel uploads never leave a creative without its image", async () => {
    await Promise.all([upload(app, alice, PNG_1X1), upload(app, alice, PNG_1X1)]);
    const creatives = await app.prisma.creative.findMany({ include: { image: true } });
    assert.equal(creatives.length, 2);
    for (const creative of creatives) assert.ok(creative.image, creative.id);
  });
});

/** A second app on the same test database, without the wipe that createTestApp does. */
async function createTestAppKeepingData(): Promise<FastifyInstance> {
  const { buildApp } = await import("../src/app.js");
  const restarted = await buildApp({ logger: { level: "silent" } });
  await restarted.ready();
  return restarted;
}
