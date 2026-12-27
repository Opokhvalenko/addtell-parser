import { strict as assert } from "node:assert";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { hasNonFiniteNumber, MAX_BODY_DEPTH } from "../src/utils/finite-numbers.js";
import { closeTestApp, createTestAppWithEnv, signInAs } from "./setup.js";

/**
 * A JSON body can carry a number that is not finite: Ajv coerces the text "Infinity" or "1e400"
 * to Infinity and then skips minimum / maximum, and JSON.parse reads the literal 1e400 as
 * Infinity. One hook refuses a body with such a number with one 400, before any handler runs;
 * a typed number field refuses the literal through Ajv first.
 */

const MESSAGE = "Numbers must be finite";
/** Texts Ajv coerces to a number that is not finite. */
const NON_FINITE = ['"Infinity"', '"-Infinity"', '"1e400"'];
/**
 * JSON.parse reads it as Infinity; a typed number field already refuses it with Ajv's own 400,
 * a route without a body schema gets the same 400 as the texts.
 */
const LITERAL = "1e400";

const errorOf = (res: { json: () => unknown }) => (res.json() as { error?: string }).error;

/** `levels` arrays inside each other around `leaf`. */
const nested = (levels: number, leaf: unknown): unknown =>
  Array.from({ length: levels }).reduce<unknown>((inner) => [inner], leaf);

describe("hasNonFiniteNumber", () => {
  const found: Array<[string, unknown]> = [
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["NaN", Number.NaN],
    ["inside an object inside an array", [{ a: 1 }, { b: { c: Number.POSITIVE_INFINITY } }]],
    ["the last value of an object", { a: 1, b: "x", c: Number.NaN }],
    ["in an object with no prototype", Object.assign(Object.create(null), { a: Number.NaN })],
    [`nesting deeper than ${MAX_BODY_DEPTH}, even with no number`, nested(MAX_BODY_DEPTH + 1, "x")],
  ];
  for (const [name, value] of found) {
    test(`finds ${name}`, () => assert.equal(hasNonFiniteNumber(value), true));
  }

  const clean: Array<[string, unknown]> = [
    ["finite numbers, 0 and -0", { a: 0, b: -0, c: [1.5, -2, Number.MAX_VALUE] }],
    ["no body", undefined],
    ["null and strings", { a: null, b: "Infinity" }],
    [`nesting of exactly ${MAX_BODY_DEPTH}`, nested(MAX_BODY_DEPTH, 1)],
    ["a Buffer (a multipart file part)", { file: Buffer.from([0xff]) }],
    ["a class instance (not a parsed JSON value)", { at: new Date(Number.NaN) }],
  ];
  for (const [name, value] of clean) {
    test(`passes ${name}`, () => assert.equal(hasNonFiniteNumber(value), false));
  }
});

describe("a route without a body schema", () => {
  let app: FastifyInstance;

  // Public, no body schema: the parsed body reaches the hook as sent
  const logout = (body: string) =>
    app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: { "content-type": "application/json" },
      payload: body,
    });

  before(async () => {
    app = await createTestAppWithEnv({});
  });
  after(async () => {
    await closeTestApp(app);
  });

  test(`the literal ${LITERAL} is a 400 from the hook`, async () => {
    const res = await logout(`{"a":[1,{"b":${LITERAL}}]}`);
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(errorOf(res), MESSAGE);
  });

  test(`nesting deeper than ${MAX_BODY_DEPTH} is a 400 from the hook, ${MAX_BODY_DEPTH} is not`, async () => {
    const deep = (levels: number) => `${"[".repeat(levels)}1${"]".repeat(levels)}`;
    const refused = await logout(deep(MAX_BODY_DEPTH + 1));
    assert.equal(refused.statusCode, 400, refused.body);
    assert.equal(errorOf(refused), MESSAGE);
    assert.equal((await logout(deep(MAX_BODY_DEPTH))).statusCode, 200);
  });
});

describe("events with a number that is not finite", () => {
  let app: FastifyInstance;

  const postRaw = (body: string) =>
    app.inject({
      method: "POST",
      url: "/api/analytics/events",
      headers: { "content-type": "application/json" },
      payload: body,
      remoteAddress: "198.51.100.40",
    });
  const bidWon = (creativeId: string, cpm: string) =>
    `{"event":"bidWon","creativeId":"${creativeId}","cpm":${cpm}}`;
  const storedCreatives = async () => {
    await app.analyticsReporter.flush();
    const rows = await app.prisma.analyticsEvent.findMany({ orderBy: { creativeId: "asc" } });
    return rows.map((r) => r.creativeId);
  };

  beforeEach(async () => {
    app = await createTestAppWithEnv({});
    await app.prisma.analyticsEvent.deleteMany();
  });
  afterEach(async () => {
    await closeTestApp(app);
  });

  for (const cpm of NON_FINITE) {
    test(`cpm ${cpm} is a 400 that does not echo the value, and nothing is kept`, async () => {
      const res = await postRaw(`[${bidWon("bad", cpm)}]`);
      assert.equal(res.statusCode, 400, res.body);
      assert.equal(errorOf(res), MESSAGE);
      assert.ok(!res.body.includes("Infinity") && !res.body.includes("1e400"), res.body);
      assert.deepEqual(await storedCreatives(), []);
    });

    test(`cpm ${cpm} after a good event in the same request refuses the whole request`, async () => {
      const res = await postRaw(`[${bidWon("good", "1.5")},${bidWon("bad", cpm)}]`);
      assert.equal(res.statusCode, 400, res.body);
      assert.deepEqual(await storedCreatives(), []);
    });
  }

  test("a bad request between two good ones does not cost the good ones their events", async () => {
    const statuses = [];
    statuses.push((await postRaw(`[${bidWon("a-good", "1.5")}]`)).statusCode);
    statuses.push((await postRaw(`[${bidWon("b-bad", '"Infinity"')}]`)).statusCode);
    statuses.push((await postRaw(`[${bidWon("c-good", "2.5")}]`)).statusCode);
    assert.deepEqual(await storedCreatives(), ["a-good", "c-good"]);
    assert.deepEqual(statuses, [204, 400, 204]);
  });

  test(`the literal ${LITERAL} as cpm is a 400 and nothing is kept`, async () => {
    const res = await postRaw(`[${bidWon("good", "1.5")},${bidWon("bad", LITERAL)}]`);
    assert.equal(res.statusCode, 400, res.body);
    assert.deepEqual(await storedCreatives(), []);
  });

  test("a finite cpm, a cpm of 0 and no cpm are stored as before", async () => {
    const res = await postRaw(
      `[${bidWon("a", "0")},${bidWon("b", "999.5")},{"event":"pageLoad","creativeId":"c"}]`,
    );
    assert.equal(res.statusCode, 204, res.body);
    assert.deepEqual(await storedCreatives(), ["a", "b", "c"]);
  });
});

describe("JSON line items with a number that is not finite", () => {
  let app: FastifyInstance;
  let alice = "";

  const postRaw = (fields: string) =>
    app.inject({
      method: "POST",
      url: "/api/adserver/line-items",
      headers: { cookie: alice, "content-type": "application/json" },
      payload: `{"name":"Ad","sizes":["300x250"],"adType":"banner","geo":[],"html":"<b>ad</b>"${fields}}`,
    });

  before(async () => {
    app = await createTestAppWithEnv({});
    alice = await signInAs(app, "alice@example.com");
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.lineItem.deleteMany();
    await app.prisma.creative.deleteMany();
  });

  for (const field of ["minCpm", "maxCpm", "frequencyPerDay"]) {
    for (const value of NON_FINITE) {
      test(`${field} ${value} is a 400 and nothing is stored`, async () => {
        const res = await postRaw(`,"${field}":${value}`);
        assert.equal(res.statusCode, 400, res.body);
        assert.equal(errorOf(res), MESSAGE);
        assert.equal(await app.prisma.lineItem.count(), 0);
        assert.equal(await app.prisma.creative.count(), 0);
      });
    }
    test(`${field} as the literal ${LITERAL} is a 400 and nothing is stored`, async () => {
      const res = await postRaw(`,"${field}":${LITERAL}`);
      assert.equal(res.statusCode, 400, res.body);
      assert.equal(await app.prisma.lineItem.count(), 0);
    });
  }

  test("finite numbers are stored as sent", async () => {
    const res = await postRaw(',"minCpm":1.2,"maxCpm":2.4,"frequencyPerDay":3');
    assert.equal(res.statusCode, 201, res.body);
    const item = await app.prisma.lineItem.findFirstOrThrow();
    assert.deepEqual([item.minCpm, item.maxCpm, item.frequencyPerDay], [1.2, 2.4, 3]);
  });
});
