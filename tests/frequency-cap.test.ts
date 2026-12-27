import { strict as assert } from "node:assert";
import { after, afterEach, before, beforeEach, describe, mock, test } from "node:test";
import type { Prisma } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { capWindow } from "../src/modules/adserver/pipeline/frequencyCap.js";
import { FREQUENCY_COUNTER_COLLECTION } from "../src/utils/mongo-ttl.js";
import {
  clearFrequencyCounters,
  closeTestApp,
  countedBids,
  createTestApp,
  createTestAppWithEnv,
  DAY_MS,
  frequencyCounters,
  signInAs,
} from "./setup.js";

let app: FastifyInstance;
const PROBE = "FrequencyCounterProbe";
const OWNER_EMAIL = "owner@example.com";
const PARALLEL_BIDS = 20;
const DUPLICATE_KEY = 11000;
const ERROR_LINE = "adserver: frequency counter failed, ad served uncounted";
const isUpdate = (command: Prisma.InputJsonObject) => "update" in command;

describe("raw update answers on the real database (the cap reads them)", () => {
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.prisma.$runCommandRaw({ drop: PROBE }).catch(() => undefined);
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.$runCommandRaw({ delete: PROBE, deletes: [{ q: {}, limit: 0 }] });
  });

  const raise = (cap: number, upsert: boolean) =>
    app.prisma.$runCommandRaw({
      update: PROBE,
      updates: [
        {
          q: { _id: "a", n: { $lt: cap } },
          u: { $inc: { n: 1 }, $setOnInsert: { expiresAt: { $date: "2100-01-01T00:00:00Z" } } },
          upsert,
        },
      ],
    });

  test("an upsert creates with n 1; at the cap the upsert is a duplicate key, not a throw", async () => {
    assert.equal((await raise(1, false)).n, 0, "no document, no upsert: nothing matched");
    const created = await raise(1, true);
    assert.equal(created.n, 1, "created and counted");
    const full = await raise(1, true);
    assert.equal(full.n, 0, "at the cap nothing is counted");
    const errors = full.writeErrors as Array<{ code: number }>;
    assert.equal(errors.length, 1, "one write error");
    assert.equal(errors[0]?.code, DUPLICATE_KEY, "the insert of the same _id is refused");
    const dated = await app.prisma.$runCommandRaw({
      count: PROBE,
      query: { expiresAt: { $type: "date" } },
    });
    assert.equal(dated.n, 1, "$date is stored as a BSON date, which the TTL index reads");
  });
});

describe("capWindow", () => {
  test("24 h windows are UTC days; the window ends at the next midnight", () => {
    const noon = Date.parse("2026-12-27T12:00:00Z");
    const { index, endsAt } = capWindow(noon, 24);
    assert.equal(endsAt.toISOString(), "2026-12-28T00:00:00.000Z");
    assert.equal(capWindow(Date.parse("2026-12-27T00:00:00Z"), 24).index, index, "same day");
    assert.equal(capWindow(Date.parse("2026-12-27T23:59:59.999Z"), 24).index, index, "same day");
    assert.equal(capWindow(Date.parse("2026-12-28T00:00:00Z"), 24).index, index + 1, "next day");
  });
});

/** Served bids of capped line items not counted, by reason. */
const skipped = async (reason: string) => {
  const metric = app.metrics?.register.getSingleMetric("adserver_impressions_skipped_total");
  const values = (await metric?.get())?.values ?? [];
  return values.find((v) => v.labels.reason === reason)?.value ?? 0;
};

describe("frequency cap: one atomic counter per visitor, line item and window", () => {
  let owner = "";
  const bid = (cookie?: string) =>
    app.inject({
      method: "GET",
      url: "/api/bid?size=300x250&type=banner",
      ...(cookie ? { headers: { cookie } } : {}),
    });
  /** A new visitor: the signed uid cookie the bid route sets (on a 204 too). */
  const newVisitor = async () => {
    const res = await app.inject({ method: "GET", url: "/api/bid?size=1x1&type=banner" });
    const uid = res.cookies.find((c) => c.name === "uid");
    assert.ok(uid, "the bid route sets a uid cookie");
    return `uid=${uid.value}`;
  };
  const capped = async (frequencyPerDay: number) => {
    const res = await app.inject({
      method: "POST",
      url: "/api/adserver/line-items",
      headers: { cookie: owner },
      payload: {
        name: "Capped",
        sizes: ["300x250"],
        adType: "banner",
        html: "<b>ad</b>",
        frequencyPerDay,
      },
    });
    assert.equal(res.statusCode, 201);
    return (res.json() as { id: string }).id;
  };
  const statusesOfParallelBids = async (cookie: string) => {
    const all = await Promise.all(Array.from({ length: PARALLEL_BIDS }, () => bid(cookie)));
    return all.map((r) => r.statusCode);
  };
  const served = (statuses: number[]) => statuses.filter((s) => s === 200).length;

  const start = async (env: Record<string, string> = {}) => {
    app = await createTestAppWithEnv({ PUBLIC_AD_OWNER_EMAILS: OWNER_EMAIL, ...env });
    await clearFrequencyCounters(app);
    await app.prisma.lineItem.deleteMany();
    await app.prisma.creative.deleteMany();
    owner = await signInAs(app, OWNER_EMAIL);
  };
  afterEach(async () => {
    mock.timers.reset();
    mock.restoreAll();
    await closeTestApp(app);
  });

  test(`cap 1, ${PARALLEL_BIDS} parallel bids of one visitor: exactly one is served`, async () => {
    await start();
    await capped(1);
    const visitor = await newVisitor();
    const statuses = await statusesOfParallelBids(visitor);
    assert.equal(served(statuses), 1, `statuses: ${statuses.join(",")}`);
    assert.equal(await countedBids(app), 1, "one counted bid");
    assert.equal((await bid(await newVisitor())).statusCode, 200, "another visitor is served");
  });

  test(`cap 3, ${PARALLEL_BIDS} parallel bids from an empty counter: exactly three`, async () => {
    await start();
    await capped(3);
    // Another visitor first: the budget has counted the collection, so the parallel bids do not
    // all wait on that first count and their raises and creates interleave
    assert.equal((await bid(await newVisitor())).statusCode, 200, "another visitor is served");
    const statuses = await statusesOfParallelBids(await newVisitor());
    assert.equal(served(statuses), 3, `statuses: ${statuses.join(",")}`);
    const counters = await frequencyCounters(app);
    assert.equal(counters.length, 2, "one counter per visitor");
    assert.deepEqual(
      counters.map((c) => c.n).sort(),
      [1, 3],
      "this visitor counted up to the cap, never past it",
    );
  });

  test("the next window serves the visitor again; the counter expires at the window end", async () => {
    await start();
    await capped(1);
    // Far in the future: the TTL monitor runs on the real clock and must not remove the counter
    const now = Date.parse("2100-01-01T12:00:00Z");
    mock.timers.enable({ apis: ["Date"], now });
    const visitor = await newVisitor();
    assert.equal((await bid(visitor)).statusCode, 200, "first bid served");
    assert.equal((await bid(visitor)).statusCode, 204, "same window: capped");
    const stored = await app.prisma.$runCommandRaw({
      count: FREQUENCY_COUNTER_COLLECTION,
      query: { expiresAt: { $type: "date", $eq: { $date: "2100-01-02T00:00:00Z" } } },
    });
    assert.equal(stored.n, 1, "expiresAt is a BSON date at the end of the UTC day");
    mock.timers.setTime(now + DAY_MS);
    assert.equal((await bid(visitor)).statusCode, 200, "next day: served again");
  });

  test("at the cap with the budget spent: still refused, and refusals spend no budget", async () => {
    await start({ IMPRESSION_GLOBAL_PER_MINUTE: "1" });
    await capped(1);
    const visitor = await newVisitor();
    assert.equal((await bid(visitor)).statusCode, 200, "counted: the only new counter allowed");
    const run = app.prisma.$runCommandRaw.bind(app.prisma);
    let updates = 0;
    Object.assign(app.prisma, {
      $runCommandRaw: (command: Prisma.InputJsonObject) => {
        if (isUpdate(command)) updates += 1;
        return run(command);
      },
    });
    assert.equal((await bid(visitor)).statusCode, 204, "at the cap: refused whatever the budget");
    assert.equal(updates, 1, "a refusal at the cap reads the count and writes no more");
    assert.equal(await skipped("rate"), 0, "a refusal is not a skip and takes no budget");
    assert.equal((await bid(await newVisitor())).statusCode, 200, "a new visitor is served");
    assert.equal((await frequencyCounters(app)).length, 1, "beyond the budget: no new counter");
    assert.equal(await skipped("rate"), 1, "the uncounted bid is a skip");
  });

  test("another bid creates the counter first: the raise is tried once more and counts", async () => {
    await start();
    await capped(2);
    // Two creates racing inside the database: this one loses. Simulated (the race cannot be
    // timed from here) with the answer the database gives, proved in the first describe
    const run = app.prisma.$runCommandRaw.bind(app.prisma);
    Object.assign(app.prisma, {
      $runCommandRaw: async (command: Prisma.InputJsonObject) => {
        const first = (command.updates as Array<{ q: { _id: string }; upsert?: boolean }>)?.[0];
        if (!first?.upsert) return run(command);
        await run({
          insert: FREQUENCY_COUNTER_COLLECTION,
          documents: [{ _id: first.q._id, n: 1, expiresAt: { $date: "2100-01-01T00:00:00Z" } }],
        });
        return { ok: 1, n: 0, writeErrors: [{ index: 0, code: DUPLICATE_KEY }] };
      },
    });
    assert.equal((await bid(await newVisitor())).statusCode, 200, "the 2nd of cap 2: served");
    assert.equal(await countedBids(app), 2, "both bids counted on the one counter");
  });

  test("the counter appears between the raise and the read, below the cap: raised again", async () => {
    await start();
    await capped(3);
    // A parallel first bid creates the counter after this bid's raise found nothing. Simulated
    // (the gap cannot be timed from here): the read finds a counter at 1 of 3
    const run = app.prisma.$runCommandRaw.bind(app.prisma);
    let created = false;
    Object.assign(app.prisma, {
      $runCommandRaw: async (command: Prisma.InputJsonObject) => {
        if (command.find === FREQUENCY_COUNTER_COLLECTION && !created) {
          created = true;
          const filter = command.filter as { _id: string };
          await run({
            insert: FREQUENCY_COUNTER_COLLECTION,
            documents: [{ _id: filter._id, n: 1, expiresAt: { $date: "2100-01-01T00:00:00Z" } }],
          });
        }
        return run(command);
      },
    });
    assert.equal((await bid(await newVisitor())).statusCode, 200, "1 of 3 counted: served");
    assert.equal(await countedBids(app), 2, "this bid raised the counter to 2");
  });

  test("the read sees room but another bid fills the counter first: refused", async () => {
    await start();
    await capped(1);
    const visitor = await newVisitor();
    assert.equal((await bid(visitor)).statusCode, 200, "1 of 1");
    // The read answers a count below the cap taken before a parallel bid filled the counter:
    // the second raise finds it full
    const run = app.prisma.$runCommandRaw.bind(app.prisma);
    Object.assign(app.prisma, {
      $runCommandRaw: (command: Prisma.InputJsonObject) =>
        command.find === FREQUENCY_COUNTER_COLLECTION
          ? Promise.resolve({ ok: 1, cursor: { firstBatch: [{ n: 0 }] } })
          : run(command),
    });
    assert.equal((await bid(visitor)).statusCode, 204, "the second raise decides: full");
  });

  test("the cap changes within a window: the counter is kept and the new cap applies", async () => {
    await start();
    const id = await capped(1);
    const visitor = await newVisitor();
    assert.equal((await bid(visitor)).statusCode, 200, "1 of 1");
    assert.equal((await bid(visitor)).statusCode, 204, "at the cap");
    await app.prisma.lineItem.update({ where: { id }, data: { frequencyPerDay: 2 } });
    assert.equal((await bid(visitor)).statusCode, 200, "raised to 2: one more");
    assert.equal((await bid(visitor)).statusCode, 204, "2 of 2");
    await app.prisma.lineItem.update({ where: { id }, data: { frequencyPerDay: 1 } });
    assert.equal((await bid(visitor)).statusCode, 204, "lowered to 1: already past it");
    assert.equal(await countedBids(app), 2, "never counted past the cap in force");
  });

  test(`cap 3, counter at 1, ${PARALLEL_BIDS} parallel bids: exactly two more`, async () => {
    await start();
    await capped(3);
    const visitor = await newVisitor();
    assert.equal((await bid(visitor)).statusCode, 200, "the first bid creates the counter");
    const statuses = await statusesOfParallelBids(visitor);
    assert.equal(served(statuses), 2, `statuses: ${statuses.join(",")}`);
    assert.equal(await countedBids(app), 3, "counted up to the cap, never past it");
  });

  const counterFind = (command: Prisma.InputJsonObject) =>
    command.find === FREQUENCY_COUNTER_COLLECTION;
  for (const [label, fails, failure] of [
    ["the update throws", isUpdate, () => Promise.reject(new Error("update failed"))],
    [
      "a write error other than a duplicate key",
      isUpdate,
      () => Promise.resolve({ ok: 1, n: 0, writeErrors: [{ index: 0, code: 121 }] }),
    ],
    [
      "the write is not acknowledged",
      isUpdate,
      () => Promise.resolve({ ok: 1, n: 0, writeConcernError: { code: 64 } }),
    ],
    ["the read throws", counterFind, () => Promise.reject(new Error("find failed"))],
    ["the read answers without a cursor", counterFind, () => Promise.resolve({ ok: 1 })],
    [
      "the read finds a counter without a count",
      counterFind,
      () => Promise.resolve({ ok: 1, cursor: { firstBatch: [{ _id: "x" }] } }),
    ],
  ] as const) {
    test(`${label}: served uncounted, the error logged once a minute, skip "error"`, async () => {
      await start();
      await capped(1);
      // Prisma's client is a proxy that `mock.method` cannot see into: replace the method itself.
      // Only that command fails; the rest (the budget's count too) still reaches the database
      const run = app.prisma.$runCommandRaw.bind(app.prisma);
      Object.assign(app.prisma, {
        $runCommandRaw: (command: Prisma.InputJsonObject) =>
          fails(command) ? failure() : run(command),
      });
      const error = mock.method(app.log, "error");
      const visitor = await newVisitor();
      assert.equal((await bid(visitor)).statusCode, 200, "fail open: served");
      assert.equal((await bid(visitor)).statusCode, 200, "nothing counted, so served again");
      const lines = error.mock.calls.filter((c) => c.arguments[1] === ERROR_LINE);
      assert.equal(lines.length, 1, "logged once in the minute");
      assert.equal(await skipped("error"), 2, "both uncounted bids are skips");
    });
  }
});
