import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import {
  clearFrequencyCounters,
  closeTestApp,
  createTestAppWithEnv,
  signInAs,
  stubQuery,
} from "./setup.js";

/**
 * Who sees an ad, how much one account may store, and what an owner can do with own ads.
 * Small caps keep the tests short; the defaults (20 line items, 20 creatives, CPM 100) only
 * change the numbers.
 */
const OPERATOR = "operator@example.com";
const OTHER_OPERATOR = "other-operator@example.com";
const DEMO = "demo@example.com";
const LINE_ITEM_CAP = 3;
const CREATIVE_CAP = 2;
const CPM_CAP = 100;
const BOUNDARY = "----adtell-safety-boundary";
const UNKNOWN_ID = "6b1802fd907550d4f0e5efee";

let app: FastifyInstance;

/** Operator and demo accounts cannot be registered through the API, so all are made in the DB. */
const signIn = (email: string) => signInAs(app, email);

const register = (target: FastifyInstance, email: string) =>
  target.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, password: "password-123" },
  });

const create = (cookie: string, body: Record<string, unknown> = {}) =>
  app.inject({
    method: "POST",
    url: "/api/adserver/line-items",
    headers: { cookie },
    payload: { name: "Ad", sizes: ["300x250"], adType: "banner", html: "<b>ad</b>", ...body },
  });

async function createId(cookie: string, body: Record<string, unknown> = {}): Promise<string> {
  const res = await create(cookie, body);
  assert.equal(res.statusCode, 201, res.body);
  return (res.json() as { id: string }).id;
}

const bid = (cookie?: string) =>
  app.inject({
    method: "GET",
    url: "/api/bid?size=300x250&type=banner",
    ...(cookie ? { headers: { cookie } } : {}),
  });

/** The "Create ad" form as the browser sends it (text fields only). */
const submitForm = (cookie: string, fields: Record<string, string>) => {
  const body = Object.entries(fields)
    .map(
      ([name, value]) =>
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
    )
    .join("");
  return app.inject({
    method: "POST",
    url: "/api/ads/lineitems",
    headers: { cookie, "content-type": `multipart/form-data; boundary=${BOUNDARY}` },
    payload: `${body}--${BOUNDARY}--\r\n`,
  });
};

const FORM = { name: "Form ad", sizes: "300x250", adType: "banner", html: "<b>form</b>" };

const list = (cookie: string) =>
  app.inject({ method: "GET", url: "/api/adserver/line-items", headers: { cookie } });

const patch = (cookie: string, id: string, payload: Record<string, unknown>) =>
  app.inject({
    method: "PATCH",
    url: `/api/adserver/line-items/${id}`,
    headers: { cookie },
    payload,
  });

const remove = (cookie: string, id: string) =>
  app.inject({ method: "DELETE", url: `/api/adserver/line-items/${id}`, headers: { cookie } });

describe("ad safety", () => {
  let alice = "";
  let bob = "";

  before(async () => {
    app = await createTestAppWithEnv({
      PUBLIC_AD_OWNER_EMAILS: ` ${OPERATOR.toUpperCase()} , ${OTHER_OPERATOR}`,
      DEMO_ACCOUNT_EMAIL: DEMO,
      MAX_LINE_ITEMS_PER_USER: String(LINE_ITEM_CAP),
      MAX_CREATIVES_PER_USER: String(CREATIVE_CAP),
      MAX_LINE_ITEM_CPM: String(CPM_CAP),
    });
    // Accounts once (password hashing is the slow part); ads are wiped before every test
    alice = await signIn("alice@example.com");
    bob = await signIn("bob@example.com");
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await clearFrequencyCounters(app);
    await app.prisma.lineItem.deleteMany();
    await app.prisma.creative.deleteMany();
  });

  describe("visibility", () => {
    test("a new account's ad is shown to its owner only", async () => {
      const id = await createId(alice);
      assert.equal((await bid()).statusCode, 204, "guest");
      assert.equal((await bid(bob)).statusCode, 204, "another account");
      const own = await bid(alice);
      assert.equal(own.statusCode, 200, "owner");
      assert.equal((own.json() as { lineItemId: string }).lineItemId, id);
    });

    test("an operator's ad is shown to everyone (email list trimmed, any case)", async () => {
      const operator = await signIn(OPERATOR);
      const id = await createId(operator);
      for (const viewer of [undefined, alice, bob]) {
        const res = await bid(viewer);
        assert.equal(res.statusCode, 200);
        assert.equal((res.json() as { lineItemId: string }).lineItemId, id);
      }
    });

    test("an invalid or expired session on the public bid route is a guest, not a 401/500", async () => {
      await createId(alice);
      for (const cookie of ["token=garbage", "token=", `${alice}x`]) {
        assert.equal((await bid(cookie)).statusCode, 204, cookie);
      }
    });

    test("a correctly signed access token is honoured only while it has not expired", async () => {
      await createId(alice);
      const user = await app.prisma.user.findUnique({ where: { email: "alice@example.com" } });
      assert.ok(user);
      const nowSeconds = Math.floor(Date.now() / 1000);
      const cookieFor = (exp: number) =>
        `token=${app.signCookie(app.jwt.sign({ id: user.id, email: user.email, tokenType: "access", exp }))}`;
      // The control: the same token shape, still valid, does get the owner's ad
      assert.equal((await bid(cookieFor(nowSeconds + 60))).statusCode, 200);
      assert.equal((await bid(cookieFor(nowSeconds - 60))).statusCode, 204);
    });

    test("operator and demo emails cannot be registered (same answer as a taken email)", async () => {
      const taken = await register(app, "alice@example.com");
      assert.equal(taken.statusCode, 409);
      // Never created in the database: only the reserved list can refuse them
      for (const email of [OTHER_OPERATOR, OTHER_OPERATOR.toUpperCase(), DEMO]) {
        const res = await register(app, email);
        assert.equal(res.statusCode, 409, email);
        assert.equal(res.body, taken.body, email);
      }
      const created = await app.prisma.user.count({
        where: { email: { in: [OTHER_OPERATOR, DEMO] } },
      });
      assert.equal(created, 0);
    });

    test("a demo account ad is not shown to guests or other accounts", async () => {
      const demo = await signIn(DEMO);
      await createId(demo);
      assert.equal((await bid()).statusCode, 204);
      assert.equal((await bid(bob)).statusCode, 204);
      assert.equal((await bid(demo)).statusCode, 200);
    });

    test("a line item whose creative is gone is skipped, not a 500 for every bid", async () => {
      await signIn(OPERATOR);
      const operator = await app.prisma.user.findUnique({ where: { email: OPERATOR } });
      assert.ok(operator);
      // What a delete racing a create leaves behind: Prisma refuses to delete a referenced
      // creative, but a create can still name one that is being deleted
      await app.prisma.lineItem.create({
        data: {
          ownerId: operator.id,
          name: "dangling",
          sizes: ["300x250"],
          adType: "banner",
          creativeId: UNKNOWN_ID,
          active: true,
        },
      });
      assert.equal((await bid()).statusCode, 204);
      const live = await createId(await signIn(OPERATOR));
      const res = await bid();
      assert.equal(res.statusCode, 200, "the healthy ad is still served");
      assert.equal((res.json() as { lineItemId: string }).lineItemId, live);
    });

    test("a paused ad stops serving, and serves again when resumed", async () => {
      const id = await createId(alice);
      assert.equal((await patch(alice, id, { active: false })).statusCode, 200);
      assert.equal((await bid(alice)).statusCode, 204);
      assert.equal((await patch(alice, id, { active: true })).statusCode, 200);
      assert.equal((await bid(alice)).statusCode, 200);
    });
  });

  describe("price ceiling", () => {
    test("a CPM above the ceiling is refused on both routes; the ceiling itself is allowed", async () => {
      assert.equal((await create(alice, { maxCpm: 1e9 })).statusCode, 400);
      assert.equal((await create(alice, { minCpm: CPM_CAP + 0.01 })).statusCode, 400);
      assert.equal((await submitForm(alice, { ...FORM, maxCpm: "1000000" })).statusCode, 400);
      assert.equal((await create(alice, { maxCpm: CPM_CAP })).statusCode, 201);
      assert.equal(await app.prisma.creative.count(), 1, "refused requests stored no creative");
    });
  });

  describe("input bounds", () => {
    const bad: Array<[string, Record<string, unknown>]> = [
      ["11 sizes", { sizes: Array.from({ length: 11 }, (_, i) => `${i + 1}x1`) }],
      ["a 201-character name", { name: "a".repeat(201) }],
      ["a name of spaces", { name: "   " }],
      ["an empty name", { name: "" }],
      ["an oversized size", { sizes: ["99999999999x1"] }],
      ["a zero size", { sizes: ["0x250"] }],
      ["21 geo codes", { geo: Array.from({ length: 21 }, () => "US") }],
      ["an unknown ad type", { adType: "popup" }],
      ["HTML over 20 000 characters", { html: "a".repeat(20_001) }],
    ];
    for (const [what, body] of bad) {
      test(`JSON: ${what} → 400`, async () => {
        assert.equal((await create(alice, body)).statusCode, 400);
      });
    }

    const badForm: Array<[string, Record<string, string>]> = [
      ["an unknown ad type (no longer turned into a banner)", { adType: "weird" }],
      ["no ad type", { adType: "" }],
      ["text where a number belongs", { maxCpm: "cheap" }],
      ["11 sizes", { sizes: Array.from({ length: 11 }, (_, i) => `${i + 1}x1`).join(",") }],
      ["a sizes field over 200 characters", { sizes: `${"1x1,".repeat(60)}1x1` }],
      ["a 201-character name", { name: "b".repeat(201) }],
    ];
    for (const [what, fields] of badForm) {
      test(`form: ${what} → 400`, async () => {
        const res = await submitForm(alice, { ...FORM, ...fields });
        assert.equal(res.statusCode, 400, res.body);
      });
    }

    test("form: a valid ad is stored like the JSON one (sizes lowered, repeats dropped)", async () => {
      const res = await submitForm(alice, { ...FORM, sizes: "300X250, 300x250,728x90", geo: "ua" });
      assert.equal(res.statusCode, 201, res.body);
      const item = await app.prisma.lineItem.findFirst();
      assert.deepEqual(item?.sizes, ["300x250", "728x90"]);
      assert.deepEqual(item?.geo, ["UA"]);
      assert.equal(item?.adType, "banner");
    });

    test("a unicode name (emoji, RTL) is stored and returned intact", async () => {
      const name = "Знижки 🎉 שלום";
      await createId(alice, { name });
      const { items } = (await list(alice)).json() as { items: Array<{ name: string }> };
      assert.equal(items[0]?.name, name);
    });
  });

  describe("caps per account", () => {
    test(`line item ${LINE_ITEM_CAP + 1} is refused with 409 and leaves no creative`, async () => {
      for (let i = 0; i < LINE_ITEM_CAP; i++) {
        // Reuse one creative so the creative cap does not come first
        const creativeId = (await app.prisma.creative.findFirst({ select: { id: true } }))?.id;
        await createId(alice, creativeId ? { creativeId, html: undefined } : {});
      }
      const creatives = await app.prisma.creative.count();
      const res = await create(alice);
      assert.equal(res.statusCode, 409);
      assert.match((res.json() as { error: string }).error, /Limit reached/);
      assert.equal(await app.prisma.creative.count(), creatives);
      assert.equal((await create(bob)).statusCode, 201, "the cap is per account");
    });

    test("form: at the cap → 409 with the error body, nothing stored", async () => {
      for (let i = 0; i < LINE_ITEM_CAP; i++) {
        const creativeId = (await app.prisma.creative.findFirst({ select: { id: true } }))?.id;
        await createId(alice, creativeId ? { creativeId, html: undefined } : {});
      }
      const items = await app.prisma.lineItem.count();
      const res = await submitForm(alice, FORM);
      assert.equal(res.statusCode, 409, res.body);
      assert.deepEqual(Object.keys(res.json()).sort(), ["error", "statusCode"]);
      assert.equal(await app.prisma.lineItem.count(), items);
    });

    test("form: an unknown creativeId → 404, nothing stored", async () => {
      const { html: _html, ...withoutHtml } = FORM;
      const res = await submitForm(alice, { ...withoutHtml, creativeId: UNKNOWN_ID });
      assert.equal(res.statusCode, 404, res.body);
      assert.equal(await app.prisma.lineItem.count(), 0);
    });

    test(`creative ${CREATIVE_CAP + 1} is refused with 409; reusing an own creative still works`, async () => {
      await createId(alice);
      const reused = await createId(alice);
      const res = await create(alice);
      assert.equal(res.statusCode, 409);
      const creativeId = (await app.prisma.lineItem.findUnique({ where: { id: reused } }))
        ?.creativeId;
      assert.equal((await create(alice, { creativeId, html: undefined })).statusCode, 201);
    });

    test("parallel creates overshoot the cap by at most the requests in flight (soft cap)", async () => {
      await createId(alice);
      const inFlight = 5;
      // All of them may pass the count before any insert lands: that is the documented race
      const results = await Promise.all(Array.from({ length: inFlight }, () => create(alice)));
      const accepted = results.filter((r) => r.statusCode === 201).length;
      const creatives = await app.prisma.creative.count({
        where: { owner: { email: "alice@example.com" } },
      });
      assert.equal(creatives, 1 + accepted, "every accepted request stored exactly one creative");
      // Once the overshoot is stored, the next request sees it
      assert.equal((await create(alice)).statusCode, 409);
    });

    test("the shared demo account drops its oldest ad instead of locking the demo", async () => {
      const demo = await signIn(DEMO);
      const first = await createId(demo);
      for (let i = 1; i < LINE_ITEM_CAP + 2; i++) await createId(demo);
      const items = await app.prisma.lineItem.findMany({ where: { owner: { email: DEMO } } });
      // Each demo ad has its own creative here, so the lower of the two caps applies
      assert.equal(items.length, Math.min(LINE_ITEM_CAP, CREATIVE_CAP));
      assert.ok(!items.some((item) => item.id === first), "the oldest one went first");
      const creatives = await app.prisma.creative.count({ where: { owner: { email: DEMO } } });
      assert.ok(creatives <= CREATIVE_CAP, `demo creatives ${creatives}`);
    });

    test("demo pruning touches only the demo account's ads", async () => {
      const aliceItems = [await createId(alice), await createId(alice)];
      const demo = await signIn(DEMO);
      for (let i = 0; i < LINE_ITEM_CAP + 2; i++) await createId(demo);
      const left = await app.prisma.lineItem.findMany({ where: { id: { in: aliceItems } } });
      assert.equal(left.length, aliceItems.length);
    });

    test("demo: reusing the creative of the ad that pruning removes still works", async () => {
      const demo = await signIn(DEMO);
      const creativeOf = async (id: string) => {
        const item = await app.prisma.lineItem.findUnique({ where: { id } });
        assert.ok(item);
        return item.creativeId;
      };
      // The oldest ad is the only user of its creative; the others share a second one
      const oldest = await createId(demo);
      const onlyInOldest = await creativeOf(oldest);
      const shared = await creativeOf(await createId(demo));
      for (let i = 2; i < LINE_ITEM_CAP; i++) {
        await createId(demo, { creativeId: shared, html: undefined });
      }
      // Upper case on purpose: ids are compared after lower-casing, like the stored ones
      const res = await create(demo, { creativeId: onlyInOldest.toUpperCase(), html: undefined });
      assert.equal(res.statusCode, 201, res.body);
      assert.ok(
        !(await app.prisma.lineItem.findUnique({ where: { id: oldest } })),
        "oldest pruned",
      );
      assert.ok(await app.prisma.creative.findUnique({ where: { id: onlyInOldest } }), "kept");
    });
  });

  describe("owner management", () => {
    test("the list shows only own line items, newest first", async () => {
      const older = await createId(alice, { name: "older" });
      const newer = await createId(alice, { name: "newer", creativeId: undefined });
      await createId(bob);
      const res = await list(alice);
      assert.equal(res.statusCode, 200);
      const { items } = res.json() as { items: Array<{ id: string; active: boolean }> };
      assert.deepEqual(
        items.map((item) => item.id),
        [newer, older],
      );
      assert.equal(items[0]?.active, true);
    });

    test("another owner's id, an unknown id and a malformed id get the same 404", async () => {
      const bobs = await createId(bob);
      const answers: string[] = [];
      for (const id of [bobs, UNKNOWN_ID, "not-an-id"]) {
        const patched = await patch(alice, id, { active: false });
        const deleted = await remove(alice, id);
        assert.equal(patched.statusCode, 404, id);
        assert.equal(deleted.statusCode, 404, id);
        answers.push(patched.body, deleted.body);
      }
      assert.equal(new Set(answers).size, 1, "identical bodies");
      const still = await app.prisma.lineItem.findUnique({ where: { id: bobs } });
      assert.equal(still?.active, true, "Bob's ad is untouched");
    });

    test("an id longer than 64 characters → 400 on delete, as documented", async () => {
      const res = await remove(alice, "a".repeat(65));
      assert.equal(res.statusCode, 400, res.body);
      assert.deepEqual(Object.keys(res.json()).sort(), ["error", "statusCode"]);
    });

    test("deleting removes the ad and its unused creative; deleting again is a 404", async () => {
      const id = await createId(alice);
      assert.equal((await remove(alice, id)).statusCode, 204);
      assert.equal(await app.prisma.lineItem.count(), 0);
      assert.equal(await app.prisma.creative.count(), 0);
      assert.equal((await remove(alice, id)).statusCode, 404);
    });

    test("a creative still used by another line item is kept", async () => {
      const first = await createId(alice);
      const creativeId = (await app.prisma.lineItem.findUnique({ where: { id: first } }))
        ?.creativeId;
      await createId(alice, { creativeId, html: undefined });
      assert.equal((await remove(alice, first)).statusCode, 204);
      assert.equal(await app.prisma.creative.count(), 1);
    });

    test("a failed save removes the creative made for it, but never a reused one", async () => {
      const reused = await createId(alice);
      const reusedCreative = (await app.prisma.lineItem.findUnique({ where: { id: reused } }))
        ?.creativeId;
      assert.ok(reusedCreative);
      // No ad uses it any more: only the "made for this request" check can keep it
      await app.prisma.lineItem.deleteMany({ where: { id: reused } });
      const restore = stubQuery(app.prisma.lineItem, "create", () =>
        Promise.reject(new Error("write failed")),
      );
      try {
        assert.equal((await create(alice)).statusCode, 500, "new creative");
        const reuse = await create(alice, {
          creativeId: reusedCreative.toUpperCase(),
          html: undefined,
        });
        assert.equal(reuse.statusCode, 500, "reused creative");
      } finally {
        restore();
      }
      const creatives = await app.prisma.creative.findMany({ select: { id: true } });
      assert.deepEqual(
        creatives.map((c) => c.id),
        [reusedCreative],
        "only the reused creative is left",
      );
    });

    test("two parallel deletes of one ad: one 204, one 404", async () => {
      const id = await createId(alice);
      const codes = (await Promise.all([remove(alice, id), remove(alice, id)]))
        .map((r) => r.statusCode)
        .sort();
      assert.deepEqual(codes, [204, 404]);
    });

    test("PATCH accepts only { active: boolean }", async () => {
      const id = await createId(alice);
      for (const payload of [{}, { active: "no" }, { maxCpm: 1 }]) {
        assert.equal((await patch(alice, id, payload)).statusCode, 400, JSON.stringify(payload));
      }
    });

    test("the management routes need a session", async () => {
      assert.equal(
        (await app.inject({ method: "GET", url: "/api/adserver/line-items" })).statusCode,
        401,
      );
      assert.equal(
        (await app.inject({ method: "DELETE", url: `/api/adserver/line-items/${UNKNOWN_ID}` }))
          .statusCode,
        401,
      );
    });
  });

  test("expired refresh tokens are removed by MongoDB (TTL index on expiresAt)", async () => {
    const res = (await app.prisma.$runCommandRaw({ listIndexes: "RefreshToken" })) as {
      cursor?: { firstBatch?: Array<{ name: string; expireAfterSeconds?: number }> };
    };
    const ttl = res.cursor?.firstBatch?.find((index) => index.name === "expiresAt_ttl");
    assert.ok(ttl, "TTL index exists");
    assert.ok((ttl.expireAfterSeconds ?? 0) > 0);
  });
});

describe("per-address limits", () => {
  let limited: FastifyInstance;
  before(async () => {
    limited = await createTestAppWithEnv({
      REGISTER_PER_IP_DAILY_MAX: "2",
      AD_CREATE_RATE_LIMIT_MAX: "2",
    });
  });
  after(async () => {
    await closeTestApp(limited);
  });

  test("registrations from one address stop at the daily limit", async () => {
    assert.equal((await register(limited, "r1@example.com")).statusCode, 201);
    assert.equal((await register(limited, "r2@example.com")).statusCode, 201);
    const third = await register(limited, "r3@example.com");
    assert.equal(third.statusCode, 429);
    assert.ok(third.headers["retry-after"]);
  });

  test("line item creation has its own per-address limit", async () => {
    const user = await limited.prisma.user.findFirst({ where: { email: "r1@example.com" } });
    assert.ok(user);
    const login = await limited.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "r1@example.com", password: "password-123" },
    });
    const cookie = `token=${login.cookies.find((c) => c.name === "token")?.value ?? ""}`;
    const post = () =>
      limited.inject({
        method: "POST",
        url: "/api/adserver/line-items",
        headers: { cookie },
        payload: { name: "Ad", sizes: ["300x250"], adType: "banner", html: "<b>ad</b>" },
      });
    assert.equal((await post()).statusCode, 201);
    assert.equal((await post()).statusCode, 201);
    assert.equal((await post()).statusCode, 429);
  });
});

test("the server does not start when the demo account is also an operator", async () => {
  await assert.rejects(
    createTestAppWithEnv({
      DEMO_ACCOUNT_EMAIL: DEMO,
      PUBLIC_AD_OWNER_EMAILS: `x@example.com,${DEMO}`,
    }),
    /DEMO_ACCOUNT_EMAIL must not be listed in PUBLIC_AD_OWNER_EMAILS/,
  );
});
