import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { imageSize } from "image-size";
import { detectImage, sanitizeCreativeHtml } from "../src/modules/adserver/creative.js";
import { multipart, PNG_1X1 } from "./multipart.js";
import { closeTestApp, createTestApp } from "./setup.js";

const HTML_BYTES = Buffer.from("<html><script>alert(1)</script></html>");

/**
 * A BMP header (4×3): a real raster image, but not a type the ad server accepts.
 * Offsets: "BM" signature at 0, DIB header size at 14, width at 18, height at 22.
 */
function bmpBytes(): Buffer {
  const bytes = Buffer.alloc(30);
  bytes.write("BM", 0);
  bytes.writeUInt32LE(40, 14);
  bytes.writeInt32LE(4, 18);
  bytes.writeInt32LE(3, 22);
  return bytes;
}

let app: FastifyInstance;

describe("sanitizeCreativeHtml", () => {
  const removed: Array<[string, RegExp]> = [
    ["<script>alert(1)</script><b>x</b>", /script/i],
    ['<img src="https://x.test/a.png" onerror="alert(1)">', /onerror/i],
    ['<iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe>', /iframe|srcdoc/i],
    ['<a href="javascript:alert(1)">x</a>', /javascript/i],
    ['<a href="java&#x73;cript:alert(1)">x</a>', /javascript|java&#x73;cript/i],
    ['<iframe src="data:text/html;base64,PHNjcmlwdD4="></iframe>', /iframe|data:text/i],
    ["<svg><script>alert(1)</script></svg>", /svg|script/i],
    ['<object data="https://x.test/a.swf"></object>', /object/i],
    ['<form action="https://evil.test"><input name="card"></form>', /form|input/i],
  ];
  for (const [input, forbidden] of removed) {
    test(`removes ${forbidden} from ${input.slice(0, 40)}`, () => {
      assert.doesNotMatch(sanitizeCreativeHtml(input), forbidden);
    });
  }

  test("keeps a normal image ad with an https link", () => {
    const html =
      '<a href="https://shop.test/" target="_blank"><img src="https://cdn.test/ad.png" alt="Sale"></a>';
    const clean = sanitizeCreativeHtml(html);
    assert.match(clean, /href="https:\/\/shop\.test\/"/);
    assert.match(clean, /src="https:\/\/cdn\.test\/ad\.png"/);
  });
});

describe("detectImage", () => {
  test("recognises a PNG by its bytes", () => {
    assert.equal(detectImage(PNG_1X1)?.mime, "image/png");
  });
  test("rejects HTML regardless of the file name it came with", () => {
    assert.equal(detectImage(HTML_BYTES), null);
  });
  test("never parses SVG: ads do not accept it, and a crafted one is slow to read", () => {
    const svg = Buffer.from('<svg width="10" height="10"></svg>');
    assert.throws(() => imageSize(svg), /disabled file type: svg/);
    assert.equal(detectImage(svg), null);
  });
  test("rejects a raster type the parser reads but ads do not accept (BMP)", () => {
    // The parser must read it, or this would pass through the parse-error path instead
    assert.equal(imageSize(bmpBytes()).type, "bmp");
    assert.equal(detectImage(bmpBytes()), null);
  });
});

async function signIn(email: string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, password: "password-123" },
  });
  return `token=${res.cookies.find((c) => c.name === "token")?.value ?? ""}`;
}

const lineItem = (cookie: string, body: Record<string, unknown>) =>
  app.inject({
    method: "POST",
    url: "/api/adserver/line-items",
    headers: { cookie },
    payload: { name: "Ad", sizes: ["300x250"], adType: "banner", geo: [], ...body },
  });

describe("creative routes", () => {
  let alice = "";
  let bob = "";

  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.lineItem.deleteMany();
    await app.prisma.creative.deleteMany();
    await app.prisma.refreshToken.deleteMany();
    await app.prisma.user.deleteMany();
    alice = await signIn("alice@example.com");
    bob = await signIn("bob@example.com");
  });

  test("HTML is sanitized before it is stored", async () => {
    const res = await lineItem(alice, {
      html: '<a href="https://shop.test/">Buy</a><iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe>',
    });
    assert.equal(res.statusCode, 201);
    const creative = await app.prisma.creative.findFirst();
    assert.ok(creative?.html?.includes("https://shop.test/"));
    assert.doesNotMatch(creative?.html ?? "", /iframe|script/i);
  });

  test("HTML with nothing allowed is rejected", async () => {
    const res = await lineItem(alice, { html: "<script>alert(1)</script>" });
    assert.equal(res.statusCode, 400);
  });

  test("a path in the name is only a name (HTML is stored only in the DB)", async () => {
    const res = await lineItem(alice, { name: "../../../evil", html: "<b>ad</b>" });
    assert.equal(res.statusCode, 201);
    const creative = await app.prisma.creative.findFirst();
    assert.equal(creative?.filename, "");
    assert.equal(creative?.url, "");
  });

  test("someone else's creative cannot be reused; an invalid id gives the same 404", async () => {
    await lineItem(alice, { html: "<b>alice</b>" });
    const aliceCreative = await app.prisma.creative.findFirst();
    for (const creativeId of [aliceCreative?.id ?? "", "not-an-object-id"]) {
      const res = await lineItem(bob, { creativeId });
      assert.equal(res.statusCode, 404, creativeId);
    }
    const own = await lineItem(alice, { creativeId: aliceCreative?.id });
    assert.equal(own.statusCode, 201);
  });

  test("invalid CPM is a 400, not a 500", async () => {
    const res = await lineItem(alice, { html: "<b>x</b>", minCpm: 5, maxCpm: 1 });
    assert.equal(res.statusCode, 400);
  });

  test("the form route parses multipart (no 415) and ignores the client's file name", async () => {
    const form = multipart(
      { name: "Image ad", sizes: "300x250", adType: "banner" },
      { name: "../../evil.png", type: "image/png", bytes: PNG_1X1 },
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/ads/lineitems",
      headers: { ...form.headers, cookie: alice },
      payload: form.payload,
    });
    assert.equal(res.statusCode, 201);
    const creative = await app.prisma.creative.findFirst();
    assert.equal(creative?.filename, "");
    assert.doesNotMatch(creative?.url ?? "", /evil/);
  });

  test("a form page opened before the update (with its removed fields) still creates the ad", async () => {
    // The old page sent these; the server never read them, and must not start rejecting them
    const form = multipart({
      name: "Old page ad",
      sizes: "300x250",
      adType: "banner",
      html: "<b>ad</b>",
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      active: "on",
      csrfToken: "stale-token",
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/ads/lineitems",
      headers: { ...form.headers, cookie: alice },
      payload: form.payload,
    });
    assert.equal(res.statusCode, 201);
    assert.equal(await app.prisma.lineItem.count(), 1);
  });

  test("HTML disguised as an image (name and MIME say PNG) is rejected", async () => {
    const form = multipart(
      { name: "Fake", sizes: "300x250" },
      { name: "ad.png", type: "image/png", bytes: HTML_BYTES },
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/ads/lineitems",
      headers: { ...form.headers, cookie: alice },
      payload: form.payload,
    });
    assert.equal(res.statusCode, 400);
    assert.equal(await app.prisma.creative.count(), 0);
  });

  test("an empty file part (0 bytes, with a file name) counts as no image", async () => {
    // Without a file name the parser drops the part, so the name is what makes this a file
    const form = multipart(
      { name: "Empty file", sizes: "300x250", adType: "banner", html: "<b>ad</b>" },
      { name: "empty.png", type: "image/png", bytes: Buffer.alloc(0) },
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/ads/lineitems",
      headers: { ...form.headers, cookie: alice },
      payload: form.payload,
    });
    assert.equal(res.statusCode, 201);
    const creative = await app.prisma.creative.findFirst();
    assert.equal(creative?.html, "<b>ad</b>");
  });
});
