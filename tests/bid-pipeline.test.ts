import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { activeFilter } from "../src/modules/adserver/pipeline/filters/active.js";
import { adTypeFilter } from "../src/modules/adserver/pipeline/filters/adType.js";
import { floorFilter } from "../src/modules/adserver/pipeline/filters/floor.js";
import { geoFilter } from "../src/modules/adserver/pipeline/filters/geo.js";
import { sizeFilter } from "../src/modules/adserver/pipeline/filters/size.js";
import { type BidCandidate, bidPipeline } from "../src/modules/adserver/pipeline/index.js";
import {
  type BidContext,
  type BidFilter,
  createBidPipeline,
} from "../src/modules/adserver/pipeline/pipeline.js";

const CTX: BidContext = { adType: "banner", size: "300x250", uid: "u1" };

type Item = { id: string };
const items: Item[] = [{ id: "a" }, { id: "b" }, { id: "c" }];

/** A filter that records each call as `<name>:<id>` and refuses the ids it is given. */
function recording(name: string, calls: string[], refuse: string[] = []): BidFilter<Item> {
  return {
    name,
    accepts: (item) => {
      calls.push(`${name}:${item.id}`);
      return !refuse.includes(item.id);
    },
  };
}

describe("createBidPipeline", () => {
  test("runs the filters in the order they were registered, per item", async () => {
    const calls: string[] = [];
    const pipeline = createBidPipeline<Item>();
    pipeline.registerFilter(recording("first", calls));
    pipeline.registerFilter(recording("second", calls));
    pipeline.registerFilter(recording("third", calls));
    const winner = await pipeline.pick(items, CTX);
    assert.equal(winner?.id, "a", "the first item accepted by all filters wins");
    assert.deepEqual(calls, ["first:a", "second:a", "third:a"], "order and no later items");
  });

  test("stops at the first refusal of an item and tries the next item", async () => {
    const calls: string[] = [];
    const pipeline = createBidPipeline<Item>();
    pipeline.registerFilter(recording("first", calls, ["a"]));
    pipeline.registerFilter(recording("second", calls, ["b"]));
    pipeline.registerFilter(recording("third", calls));
    const winner = await pipeline.pick(items, CTX);
    assert.equal(winner?.id, "c", "a and b are refused");
    assert.deepEqual(
      calls,
      ["first:a", "first:b", "second:b", "first:c", "second:c", "third:c"],
      "a refused item is not shown to the later filters",
    );
  });

  test("passes the context to every filter and waits for an async one", async () => {
    const seen: BidContext[] = [];
    const pipeline = createBidPipeline<Item>();
    pipeline.registerFilter({
      name: "async",
      accepts: async (item, ctx) => {
        seen.push(ctx);
        await new Promise((resolve) => setTimeout(resolve, 1));
        return item.id === "b";
      },
    });
    const winner = await pipeline.pick(items, CTX);
    assert.equal(winner?.id, "b", "the async refusal of a is awaited");
    assert.deepEqual(seen, [CTX, CTX], "the same context for each item");
  });

  test("null when every item is refused or there are no items", async () => {
    const pipeline = createBidPipeline<Item>();
    pipeline.registerFilter({ name: "none", accepts: () => false });
    assert.equal(await pipeline.pick(items, CTX), null, "all refused");
    assert.equal(await pipeline.pick([], CTX), null, "no items");
  });

  test("with no filters the first item wins", async () => {
    const pipeline = createBidPipeline<Item>();
    assert.equal((await pipeline.pick(items, CTX))?.id, "a", "first item");
  });

  test("a filter that throws rejects the pick", async () => {
    const pipeline = createBidPipeline<Item>();
    pipeline.registerFilter({
      name: "broken",
      accepts: () => {
        throw new Error("boom");
      },
    });
    await assert.rejects(pipeline.pick(items, CTX), /boom/);
  });
});

describe("the bid filters", () => {
  test("active: a paused item is refused, an item without the flag passes", () => {
    assert.equal(activeFilter.accepts({ active: true }, CTX), true, "active");
    assert.equal(activeFilter.accepts({ active: false }, CTX), false, "paused");
    assert.equal(activeFilter.accepts({}, CTX), true, "no flag");
  });

  test("adType: only the requested type", () => {
    assert.equal(adTypeFilter.accepts({ adType: "banner" }, CTX), true, "banner");
    assert.equal(adTypeFilter.accepts({ adType: "video" }, CTX), false, "video");
  });

  test("size: only an item listing the requested size", () => {
    assert.equal(sizeFilter.accepts({ sizes: ["300x250", "728x90"] }, CTX), true, "listed");
    assert.equal(sizeFilter.accepts({ sizes: ["728x90"] }, CTX), false, "not listed");
  });

  test("geo: no country keeps every item", () => {
    for (const geo of [undefined, ""]) {
      const ctx = { ...CTX, geo };
      assert.equal(geoFilter.accepts({ geo: ["UA"] }, ctx), true, `targeted, geo ${geo}`);
      assert.equal(geoFilter.accepts({ geo: [] }, ctx), true, `empty, geo ${geo}`);
      assert.equal(geoFilter.accepts({}, ctx), true, `unset, geo ${geo}`);
      assert.equal(geoFilter.accepts({ geo: null }, ctx), true, `null, geo ${geo}`);
    }
  });

  test("geo: a country keeps the items for it and the untargeted ones", () => {
    const ua = { ...CTX, geo: "UA" };
    const us = { ...CTX, geo: "US" };
    assert.equal(geoFilter.accepts({ geo: ["UA"] }, ua), true, "UA for UA");
    assert.equal(geoFilter.accepts({ geo: ["UA"] }, us), false, "UA for US");
    assert.equal(geoFilter.accepts({ geo: [] }, us), true, "untargeted for US");
    assert.equal(geoFilter.accepts({}, us), true, "unset for US");
    assert.equal(geoFilter.accepts({ geo: null }, us), true, "null for US");
  });

  test("geo: the match is case-sensitive, callers pass an upper-case code", () => {
    assert.equal(geoFilter.accepts({ geo: ["UA"] }, { ...CTX, geo: "ua" }), false, "lower case");
  });

  test("floor: no floor keeps every item", () => {
    assert.equal(floorFilter.accepts({ minCpm: 1, maxCpm: 2 }, CTX), true, "no floor");
  });
});

describe("bidPipeline", () => {
  test("registers the six filters in their order, the cap last", () => {
    assert.deepEqual(
      bidPipeline(fakeApp([])).names(),
      ["active", "adType", "size", "geo", "floor", "frequencyCap"],
      "registered names",
    );
  });

  test("pick.ts imports no filter: the pipeline is the only path", () => {
    const source = readFileSync(
      new URL("../src/modules/adserver/service/pick.ts", import.meta.url),
      "utf8",
    );
    assert.doesNotMatch(source, /pipeline\/(filters\/|frequencyCap)/, "no filter import");
  });

  /** An app whose counter updates say for which line items the cap was read (each one counts). */
  function fakeApp(counts: string[]): FastifyInstance {
    return {
      config: {
        FREQUENCY_WINDOW_HOURS: 24,
        IMPRESSION_GLOBAL_PER_MINUTE: 600,
        IMPRESSION_MAX_STORED: 200_000,
      },
      prisma: {
        // The counter id is `<uid>:<lineItemId>:<window>`
        $runCommandRaw: async (command: { updates: Array<{ q: { _id: string } }> }) => {
          counts.push(command.updates[0]?.q._id.split(":")[1] ?? "");
          return { n: 1, nModified: 1, ok: 1 };
        },
      },
    } as unknown as FastifyInstance;
  }

  function candidate(id: string, over: Partial<BidCandidate> = {}): BidCandidate {
    return {
      id,
      active: true,
      adType: "banner",
      sizes: ["300x250"],
      geo: [],
      minCpm: 1,
      maxCpm: 2,
      frequencyPerDay: 1,
      ...over,
    } as BidCandidate;
  }

  test("the frequency cap is read last: only for an item every other filter accepts", async () => {
    const counts: string[] = [];
    const pipeline = bidPipeline(fakeApp(counts));
    const list = [
      candidate("paused", { active: false }),
      candidate("video", { adType: "video" }),
      candidate("small", { sizes: ["728x90"] }),
      candidate("de", { geo: ["DE"] }),
      candidate("cheap", { maxCpm: 1.4, minCpm: 0.1 }),
      candidate("ok"),
      candidate("after"),
    ];
    const winner = await pipeline.pick(list, { ...CTX, geo: "UA", floorCpm: 1.5 });
    assert.equal(winner?.id, "ok", "the first item that passes everything");
    assert.deepEqual(counts, ["ok"], "no cap read for refused items or after the winner");
  });

  test("an uncapped item is served without a cap read", async () => {
    const counts: string[] = [];
    const winner = await bidPipeline(fakeApp(counts)).pick(
      [candidate("free", { frequencyPerDay: null })],
      CTX,
    );
    assert.equal(winner?.id, "free", "served");
    assert.deepEqual(counts, [], "no read");
  });
});
