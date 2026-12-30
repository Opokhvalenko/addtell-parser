import { strict as assert } from "node:assert";
import { after, afterEach, before, beforeEach, describe, mock, test } from "node:test";
import type { Prisma } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { EDGE_SECRET_HEADER } from "../src/utils/client-ip.js";
import { FREQUENCY_COUNTER_COLLECTION } from "../src/utils/mongo-ttl.js";
import { VISITOR_COUNTRY_HEADER } from "../src/utils/visitor-country.js";
import {
  clearFrequencyCounters,
  closeTestApp,
  countedBids,
  createTestAppWithEnv,
  frequencyCounters,
  signInAs,
} from "./setup.js";

let app: FastifyInstance;
let owner = "";
/** The site's edge secret (`EDGE_PROXY_SECRET`): only next to it is the country header read. */
const EDGE_SECRET = "ab".repeat(32);
/** The secret before a rotation (`EDGE_PROXY_SECRET_PREVIOUS`): still trusted. */
const PREVIOUS_EDGE_SECRET = "cd".repeat(32);

/** The operator account cannot be registered through the API; it is created in the database. */
const signIn = (email: string) => signInAs(app, email);

const createLineItem = (body: Record<string, unknown>) =>
  app.inject({
    method: "POST",
    url: "/api/adserver/line-items",
    headers: { cookie: owner },
    payload: { name: "Ad", sizes: ["300x250"], adType: "banner", html: "<b>ad</b>", ...body },
  });

/** A publisher page asking the own ad server for a 300x250 banner. */
const bid = (query = "size=300x250&type=banner", cookie?: string) =>
  app.inject({
    method: "GET",
    url: `/api/bid?${query}`,
    ...(cookie ? { headers: { cookie } } : {}),
  });

/** Creates a line item, checks it was created and returns its id. */
const createdId = async (body: Record<string, unknown>): Promise<string> => {
  const res = await createLineItem(body);
  assert.equal(res.statusCode, 201);
  const created: { id: string } = res.json();
  return created.id;
};

const uidCookie = (res: Awaited<ReturnType<typeof bid>>) => {
  const uid = res.cookies.find((c) => c.name === "uid");
  return uid ? `uid=${uid.value}` : "";
};

describe("own ad server: GET /api/bid", () => {
  before(async () => {
    // The owner is the operator here: these tests are about serving, not about who may see an ad.
    // Each test signs the owner in: more logins than the per-email limit allows (that limit is
    // tested in auth-session.test.ts)
    app = await createTestAppWithEnv({
      PUBLIC_AD_OWNER_EMAILS: "owner@example.com",
      AUTH_EMAIL_RATE_LIMIT_MAX: "1000",
      EDGE_PROXY_SECRET: EDGE_SECRET,
      EDGE_PROXY_SECRET_PREVIOUS: PREVIOUS_EDGE_SECRET,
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
    owner = await signIn("owner@example.com");
  });

  test("no line item for the size → 204", async () => {
    await createLineItem({});
    assert.equal((await bid("size=728x90&type=banner")).statusCode, 204);
  });

  test("frequency cap per visitor: the same uid is capped, a new visitor is not", async () => {
    const created = await createLineItem({ frequencyPerDay: 1 });
    assert.equal(created.statusCode, 201);

    const first = await bid();
    assert.equal(first.statusCode, 200);
    const visitor = uidCookie(first);
    assert.ok(visitor, "a signed uid cookie identifies the visitor");

    assert.equal((await bid(undefined, visitor)).statusCode, 204, "same visitor, over the cap");
    assert.equal(await countedBids(app), 1, "the capped bid was counted once");
    assert.equal((await bid()).statusCode, 200, "a new visitor still gets the ad");
  });

  test("a uid in the query cannot spend another visitor's cap", async () => {
    // A cap of 2 leaves room: honouring the query uid would count a 2nd bid on the victim
    await createLineItem({ frequencyPerDay: 2 });
    const visitor = uidCookie(await bid());
    // The cookie is signed; the counter id starts with the bare id
    const victimUid = String(app.unsignCookie(visitor.slice("uid=".length)).value);
    // Someone else names the visitor's uid in the query: it is not a known parameter
    await bid(`size=300x250&type=banner&uid=${encodeURIComponent(victimUid)}`);
    const victimCounted = (await frequencyCounters(app))
      .filter((c) => c._id.startsWith(`${victimUid}:`))
      .reduce((sum, c) => sum + c.n, 0);
    assert.equal(victimCounted, 1, "only the visitor's own bid is counted on the visitor's uid");
  });

  test("country: from the site's header next to the edge secret, else unknown", async () => {
    await createdId({ name: "UA only", geo: ["UA"], maxCpm: 2.6 });
    await createdId({ name: "Anywhere", maxCpm: 1 });
    /** The name of the served line item for this country header and secret. */
    const servedFor = async (country: string | undefined, secret: string | undefined) => {
      const res = await app.inject({
        method: "GET",
        url: "/api/bid?size=300x250&type=banner",
        headers: {
          ...(secret === undefined ? {} : { [EDGE_SECRET_HEADER]: secret }),
          ...(country === undefined ? {} : { [VISITOR_COUNTRY_HEADER]: country }),
        },
      });
      assert.equal(res.statusCode, 200, `country ${country}, secret ${secret}`);
      const won = await app.prisma.lineItem.findUnique({ where: { id: res.json().lineItemId } });
      return won?.name;
    };
    assert.equal(await servedFor("UA", EDGE_SECRET), "UA only", "trusted UA: the UA ad");
    assert.equal(await servedFor("ua", EDGE_SECRET), "UA only", "lower case");
    assert.equal(await servedFor("UA", PREVIOUS_EDGE_SECRET), "UA only", "previous secret");
    assert.equal(await servedFor("DE", EDGE_SECRET), "Anywhere", "trusted DE: not the UA ad");
    assert.equal(await servedFor("UA", "guess"), "Anywhere", "wrong secret: unknown");
    assert.equal(await servedFor("UA", undefined), "Anywhere", "no secret: unknown");
    assert.equal(await servedFor("UKR", EDGE_SECRET), "Anywhere", "not two letters: unknown");
    assert.equal(await servedFor(undefined, EDGE_SECRET), "Anywhere", "no header: unknown");
  });

  test("country: a geo in the query is refused, whatever its value", async () => {
    await createLineItem({});
    for (const geo of ["UA", "us", "", "USA"]) {
      const res = await bid(`size=300x250&type=banner&geo=${geo}`);
      assert.equal(res.statusCode, 400, `geo=${geo}`);
      assert.equal(res.json().error, "geo is set by the server", `geo=${geo}`);
    }
  });

  test("order: the dearest bid price wins, also when only minCpm is set; equal → the newer", async () => {
    await createdId({ name: "Only min", minCpm: 50 });
    await createdId({ name: "Low max", maxCpm: 1 });
    assert.equal((await bid()).json().cpm, 50, "minCpm 50 beats maxCpm 1");

    await createdId({ name: "Older 50", minCpm: 10, maxCpm: 50 });
    const newest = await createdId({ name: "Newest 50", minCpm: 50 });
    assert.equal((await bid()).json().lineItemId, newest, "the newest of the ads at 50");
  });

  test("order: the cut to 50 candidates keeps the dearest ad, even the oldest one", async () => {
    const dearest = await createdId({ name: "Dearest", minCpm: 50 });
    const {
      id: _id,
      createdAt: _createdAt,
      ...template
    } = await app.prisma.lineItem.findUniqueOrThrow({
      where: { id: dearest },
    });
    await app.prisma.lineItem.createMany({
      data: Array.from({ length: 50 }, (_, i) => ({
        ...template,
        name: `Cheap ${i}`,
        minCpm: null,
        maxCpm: 1,
      })),
    });
    assert.equal((await bid()).json().lineItemId, dearest);
  });

  test("floor: compared with the bid price (maxCpm, else minCpm, else 0)", async () => {
    /** Status and served cpm of a bid for this slot size with this floor ("" = no floor). */
    const withFloor = async (size: string, floor: string) => {
      const floorParam = floor === "" ? "" : `&floorCpm=${floor}`;
      const res = await bid(`size=${size}&type=banner${floorParam}`);
      if (res.statusCode !== 200) return { status: res.statusCode, cpm: undefined };
      const served: { cpm: number } = res.json();
      return { status: res.statusCode, cpm: served.cpm };
    };
    // Bid prices 2.4 and 0.6 in one slot; each other case has a slot of its own
    await createdId({ name: "Range", minCpm: 1.2, maxCpm: 2.4 });
    await createdId({ name: "Cheap", maxCpm: 0.6 });
    await createdId({ name: "Min only", sizes: ["728x90"], minCpm: 0.8 });
    await createdId({ name: "No price", sizes: ["320x50"] });

    assert.deepEqual(await withFloor("300x250", ""), { status: 200, cpm: 2.4 }, "no floor");
    assert.deepEqual(await withFloor("300x250", "0.5"), { status: 200, cpm: 2.4 }, "floor 0.5");
    assert.deepEqual(await withFloor("300x250", "1"), { status: 200, cpm: 2.4 }, "floor 1");
    assert.deepEqual(await withFloor("300x250", "2.4"), { status: 200, cpm: 2.4 }, "floor 2.4");
    assert.deepEqual(
      await withFloor("300x250", "2.41"),
      { status: 204, cpm: undefined },
      "floor 2.41",
    );
    assert.deepEqual(await withFloor("728x90", "0.8"), { status: 200, cpm: 0.8 }, "floor 0.8");
    assert.deepEqual(
      await withFloor("728x90", "0.81"),
      { status: 204, cpm: undefined },
      "floor 0.81",
    );
    assert.deepEqual(await withFloor("320x50", "0"), { status: 200, cpm: 0 }, "floor 0");
    assert.deepEqual(
      await withFloor("320x50", "0.01"),
      { status: 204, cpm: undefined },
      "floor 0.01",
    );
  });

  test("ad type: the requested type is served, in any case; a missing type means banner", async () => {
    const bannerId = await createdId({ name: "Banner" });
    // The video item bids higher, so a wrong fallback to "any type" would serve it, not the banner
    const videoId = await createdId({ name: "Video", adType: "video", maxCpm: 5 });
    const servedId = async (query: string) => {
      const res = await bid(query);
      assert.equal(res.statusCode, 200, query);
      const served: { lineItemId: string } = res.json();
      return served.lineItemId;
    };
    assert.equal(await servedId("size=300x250&type=video"), videoId);
    assert.equal(await servedId("size=300x250&type=VIDEO"), videoId);
    assert.equal(await servedId("size=300x250"), bannerId);
  });

  test("create: a country that is not two letters is a 400 and nothing is stored", async () => {
    for (const geo of ["USA", "U1", " us "]) {
      const res = await createLineItem({ geo: [geo] });
      assert.equal(res.statusCode, 400, geo);
    }
    assert.equal(await app.prisma.lineItem.count(), 0);
  });

  test("ad type: an unknown or empty type is a 400, not a banner", async () => {
    await createLineItem({});
    for (const type of ["unknown", "xyz", ""]) {
      const res = await bid(`size=300x250&type=${type}`);
      assert.equal(res.statusCode, 400, `type=${type}`);
      assert.deepEqual(Object.keys(res.json()).sort(), ["error", "statusCode"], `type=${type}`);
    }
  });

  test("a 200 sends every bid field (the response schema drops none)", async () => {
    await createLineItem({});
    const res = await bid();
    assert.equal(res.statusCode, 200);
    assert.deepEqual(Object.keys(res.json()).sort(), [
      "adm",
      "adomain",
      "cpm",
      "cur",
      "h",
      "lineItemId",
      "ttl",
      "w",
    ]);
  });

  test("size: an upper-case X matches the stored lower-case size", async () => {
    await createLineItem({});
    assert.equal((await bid("size=300X250&type=banner")).statusCode, 200);
  });
});

/** Served bids of capped line items not counted, by reason (`rate`, `stored_cap`, `error`). */
const skipped = async (reason: string) => {
  const metric = app.metrics?.register.getSingleMetric("adserver_impressions_skipped_total");
  const values = (await metric?.get())?.values ?? [];
  return values.find((v) => v.labels.reason === reason)?.value ?? 0;
};

const OWNER_EMAIL = "owner@example.com";
const CAPPED = { frequencyPerDay: 5 };
const NEW_VISITORS = 5;
const UNCAPPED_BIDS = 3;
const TEST_PER_MINUTE = 2;
const TEST_MAX_STORED = 2;
const LEADERBOARD = "size=728x90&type=banner";
const SKIP_LOG_LINE = "adserver: impressions served but not counted";
const COUNT_ERROR_LINE = "adserver: could not count frequency counters, none created";

/** Counter documents stored: one per visitor, capped line item and window. */
const storedCounters = async () => (await frequencyCounters(app)).length;

/** A fresh app (so a fresh counter budget) per test, with the given budget limits. */
const startWith = async (env: Record<string, string> = {}) => {
  app = await createTestAppWithEnv({ PUBLIC_AD_OWNER_EMAILS: OWNER_EMAIL, ...env });
  await clearFrequencyCounters(app);
  owner = await signIn(OWNER_EMAIL);
};

/** Bids as `n` new visitors (no uid cookie), each must be served. */
const bidAsNewVisitors = async (n: number, query?: string) => {
  for (let i = 0; i < n; i += 1) {
    assert.equal((await bid(query)).statusCode, 200, `new visitor ${i + 1} is served`);
  }
};

describe("own ad server: only a capped bid writes a counter (ABE-R37)", () => {
  afterEach(async () => {
    await closeTestApp(app);
    mock.restoreAll();
  });

  for (const [label, body] of [
    ["no frequency cap", {}],
    ["frequencyPerDay 0", { frequencyPerDay: 0 }],
  ] as const) {
    test(`${label}: bids are served and nothing is stored`, async () => {
      await startWith();
      await createdId(body);
      await bidAsNewVisitors(NEW_VISITORS);
      assert.equal(await storedCounters(), 0, "an uncapped bid writes no counter");
      assert.equal(await skipped("rate"), 0, "no skip counted for an uncapped bid");
      assert.equal(await skipped("stored_cap"), 0, "no skip counted for an uncapped bid");
    });
  }

  test("an invalid size gets 400 and stores nothing", async () => {
    await startWith();
    await createdId(CAPPED);
    assert.equal((await bid("size=huge&type=banner")).statusCode, 400);
    assert.equal(await storedCounters(), 0, "a refused bid writes nothing");
  });

  test("uncapped bids do not spend the budget of capped ones", async () => {
    await startWith({ IMPRESSION_GLOBAL_PER_MINUTE: "1" });
    await createdId({ sizes: ["728x90"] });
    await createdId(CAPPED);
    await bidAsNewVisitors(UNCAPPED_BIDS, LEADERBOARD);
    await bidAsNewVisitors(1);
    assert.equal(await storedCounters(), 1, "the capped bid still has budget");
    assert.equal(await skipped("rate"), 0, "nothing was skipped");
    assert.equal(await skipped("stored_cap"), 0, "nothing was skipped");
  });

  test("over the per-minute budget the ad is served and the row skipped", async () => {
    await startWith({ IMPRESSION_GLOBAL_PER_MINUTE: String(TEST_PER_MINUTE) });
    await createdId(CAPPED);
    const warn = mock.method(app.log, "warn");
    await bidAsNewVisitors(TEST_PER_MINUTE + 1);
    assert.equal(await storedCounters(), TEST_PER_MINUTE, "counters up to the budget");
    assert.equal(await skipped("rate"), 1, "one bid over the budget is counted");
    const lines = warn.mock.calls.filter((c) => c.arguments[1] === SKIP_LOG_LINE);
    assert.equal(lines.length, 1, "the skip is logged once");
    assert.deepEqual(lines[0]?.arguments[0], { skipped: { rate: 1 } }, "with its count by reason");
  });

  test("with the stored cap reached the ad is served and the row skipped", async () => {
    await startWith({ IMPRESSION_MAX_STORED: String(TEST_MAX_STORED) });
    const lineItemId = await createdId(CAPPED);
    // Before the first bid: the budget counts the collection once and then keeps the count
    await app.prisma.$runCommandRaw({
      insert: FREQUENCY_COUNTER_COLLECTION,
      documents: Array.from({ length: TEST_MAX_STORED }, (_, i) => ({
        _id: `seeded-${i}:${lineItemId}:0`,
        n: 1,
        expiresAt: { $date: "2100-01-01T00:00:00Z" },
      })),
    });
    await bidAsNewVisitors(1);
    assert.equal(await storedCounters(), TEST_MAX_STORED, "the cap holds");
    assert.equal(await skipped("stored_cap"), 1, "the skip is counted as stored_cap");
  });

  test("when the count fails the ad is served, nothing stored, the error logged", async () => {
    await startWith();
    await createdId(CAPPED);
    // Prisma's client is a proxy that `mock.method` cannot see into: replace the method itself.
    // Only the budget's count fails; the counter's own update and find still reach the database
    const run = app.prisma.$runCommandRaw.bind(app.prisma);
    Object.assign(app.prisma, {
      $runCommandRaw: (command: Prisma.InputJsonObject) =>
        "count" in command ? Promise.reject(new Error("count failed")) : run(command),
    });
    const error = mock.method(app.log, "error");
    await bidAsNewVisitors(1);
    assert.equal(await storedCounters(), 0, "an unknown count creates no counter");
    const countErrors = error.mock.calls.filter((c) => c.arguments[1] === COUNT_ERROR_LINE);
    assert.equal(countErrors.length, 1, "the failed count is logged once");
    // While the count is unknown the budget has no room: reported as the stored cap
    assert.equal(await skipped("stored_cap"), 1, "the skip is counted as stored_cap");
  });

  test("HEAD /api/bid is not served and stores nothing", async () => {
    await startWith();
    await createdId(CAPPED);
    const res = await app.inject({ method: "HEAD", url: "/api/bid?size=300x250&type=banner" });
    assert.equal(res.statusCode, 404, "no HEAD route next to GET /api/bid");
    assert.equal(await storedCounters(), 0, "a HEAD request writes nothing");
  });

  test("over the budget the frequency cap is best-effort: a capped visitor is served again", async () => {
    await startWith({ IMPRESSION_GLOBAL_PER_MINUTE: "1" });
    await createdId({ frequencyPerDay: 1 });
    await bidAsNewVisitors(1);
    const first = await bid();
    assert.equal(first.statusCode, 200, "the visitor is served");
    const again = await bid(undefined, uidCookie(first));
    assert.equal(again.statusCode, 200, "no row was stored, so the cap does not hide the ad");
    assert.equal(await skipped("rate"), 2, "both of the visitor's bids were over the budget");
  });
});
