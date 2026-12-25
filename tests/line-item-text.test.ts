import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { GEO_CODE_PATTERN } from "../src/modules/adserver/schemas.js";
import { closeTestApp, createTestAppWithEnv, signInAs } from "./setup.js";

const HIGH = "\uD800";
const LOW = "\uDC00";
const PAIR = "😀";
const DEMO = "demo@example.com";
const LINE_ITEM_CAP = 2;
const GEO_PATTERN_MESSAGE = `body/geo/0 must match pattern "${GEO_CODE_PATTERN}"`;
const BOUNDARY = "----adtell-text-boundary";

/** A form part whose text is sent as UTF-16LE: the parser decodes it without replacing lone halves. */
function utf16Form(name: string) {
  const head = (field: string, extra = "") =>
    Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${field}"\r\n${extra}\r\n`);
  const payload = Buffer.concat([
    head("name", "Content-Type: text/plain; charset=utf-16le\r\n"),
    Buffer.from(name, "utf16le"),
    Buffer.from("\r\n"),
    head("sizes"),
    Buffer.from("300x250\r\n"),
    head("adType"),
    Buffer.from("banner\r\n"),
    head("html"),
    Buffer.from("<b>ad</b>\r\n"),
    Buffer.from(`--${BOUNDARY}--\r\n`),
  ]);
  return { payload, headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}` } };
}

describe("line item text with a lone surrogate", () => {
  let app: FastifyInstance;
  let alice = "";

  const lineItem = (cookie: string, body: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: "/api/adserver/line-items",
      headers: { cookie },
      payload: {
        name: "Ad",
        sizes: ["300x250"],
        adType: "banner",
        geo: [],
        html: "<b>ad</b>",
        ...body,
      },
    });
  const formLineItem = (cookie: string, name: string) => {
    const form = utf16Form(name);
    return app.inject({
      method: "POST",
      url: "/api/ads/lineitems",
      headers: { ...form.headers, cookie },
      payload: form.payload,
    });
  };
  const errorOf = (res: { json: () => unknown }) => (res.json() as { error?: string }).error;

  before(async () => {
    app = await createTestAppWithEnv({
      DEMO_ACCOUNT_EMAIL: DEMO,
      MAX_LINE_ITEMS_PER_USER: String(LINE_ITEM_CAP),
    });
    alice = await signInAs(app, "alice@example.com");
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.lineItem.deleteMany();
    await app.prisma.creative.deleteMany();
  });

  const refused: Array<[string, Record<string, unknown>, string]> = [];
  for (const [half, char] of [
    ["high", HIGH],
    ["low", LOW],
  ] as const) {
    refused.push(
      [`name with a ${half} half`, { name: `Sale${char}` }, "name must be valid Unicode text"],
      // Not two letters: the schema's pattern refuses it before the Unicode check
      [`geo with a ${half} half`, { geo: [`U${char}`] }, GEO_PATTERN_MESSAGE],
      [`html with a ${half} half`, { html: `<b>ok${char}</b>` }, "html must be valid Unicode text"],
    );
  }
  for (const [name, body, message] of refused) {
    test(`JSON: ${name} is a 400 and nothing is stored`, async () => {
      const res = await lineItem(alice, body);
      assert.equal(res.statusCode, 400);
      assert.equal(errorOf(res), message);
      assert.equal(await app.prisma.lineItem.count(), 0);
      assert.equal(await app.prisma.creative.count(), 0);
    });
  }

  test("JSON: a valid pair in name and html is stored as sent", async () => {
    const res = await lineItem(alice, { name: `Sale ${PAIR}`, html: `<b>Hi ${PAIR}</b>` });
    assert.equal(res.statusCode, 201);
    const item = await app.prisma.lineItem.findFirst({ include: { creative: true } });
    assert.equal(item?.name, `Sale ${PAIR}`);
    assert.equal(item?.creative.html, `<b>Hi ${PAIR}</b>`);
  });

  test("form: a UTF-16LE name part with a lone half is a 400 and nothing is stored", async () => {
    const res = await formLineItem(alice, `Sale${LOW}`);
    assert.equal(res.statusCode, 400);
    assert.equal(errorOf(res), "name must be valid Unicode text");
    assert.equal(await app.prisma.lineItem.count(), 0);
    assert.equal(await app.prisma.creative.count(), 0);
  });

  test("form: a UTF-16LE name part with a valid pair is stored as sent", async () => {
    const res = await formLineItem(alice, `Sale ${PAIR}`);
    assert.equal(res.statusCode, 201);
    assert.equal((await app.prisma.lineItem.findFirst())?.name, `Sale ${PAIR}`);
  });

  test("at the cap, a normal account gets the 400, not 409 «Limit reached»", async () => {
    for (let i = 0; i < LINE_ITEM_CAP; i += 1) {
      assert.equal((await lineItem(alice, { name: `Ad ${i}` })).statusCode, 201);
    }
    const res = await lineItem(alice, { name: `Sale${LOW}` });
    assert.equal(res.statusCode, 400);
    assert.equal(errorOf(res), "name must be valid Unicode text");
  });

  test("at the cap, the demo account gets the 400 and keeps all its ads", async () => {
    const demo = await signInAs(app, DEMO);
    for (let i = 0; i < LINE_ITEM_CAP; i += 1) {
      assert.equal((await lineItem(demo, { name: `Demo ${i}` })).statusCode, 201);
    }
    // Signing in may restore demo ads: the cap must be exactly full before the bad request
    assert.equal(await app.prisma.lineItem.count(), LINE_ITEM_CAP);
    const idsBefore = (await app.prisma.lineItem.findMany({ select: { id: true } })).map(
      (r) => r.id,
    );
    const res = await lineItem(demo, { name: `Sale${LOW}` });
    assert.equal(res.statusCode, 400);
    const idsAfter = (await app.prisma.lineItem.findMany({ select: { id: true } })).map(
      (r) => r.id,
    );
    assert.deepEqual([...idsAfter].sort(), [...idsBefore].sort());
  });
});
