import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { HOUSE_AD_SIZES, houseAdHtml } from "../src/modules/adserver/house-ads.js";
import { closeTestApp, createTestApp } from "./setup.js";

const run = promisify(execFile);
const SCRIPT = "scripts/seed-demo-ads.ts";
const BACKEND_ROOT = join(import.meta.dirname, "..");
const OPERATOR_EMAIL = "house-ads@example.com";
const NAME_PREFIX = "AdTell demo";
/** The CPM the house ads bid: the demo account's own ads bid more and win a demo session. */
const HOUSE_CPM = 1;
const OLD_HTML = "<div>an older house ad</div>";

/** Runs the seed against the test database; a failed run fails the test with its stderr. */
async function seed(): Promise<void> {
  try {
    await run(process.execPath, ["--import", "tsx", SCRIPT], {
      cwd: BACKEND_ROOT,
      env: {
        PATH: process.env.PATH ?? "",
        NODE_NO_WARNINGS: "1",
        DATABASE_URL: process.env.DATABASE_URL ?? "",
        PUBLIC_AD_OWNER_EMAILS: OPERATOR_EMAIL,
      },
    });
  } catch (error: unknown) {
    const stderr = error instanceof Error && "stderr" in error ? String(error.stderr) : "";
    assert.fail(`seed-demo-ads failed: ${stderr || String(error)}`);
  }
}

describe("seed:demo-ads publishes the house ads", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    // A fresh app wipes the database: every test starts empty
    if (app) await closeTestApp(app);
    app = await createTestApp();
  });
  after(async () => {
    // Leave no house rows behind for the next test file
    const owner = await app.prisma.user.findUnique({ where: { email: OPERATOR_EMAIL } });
    if (owner) {
      await app.prisma.lineItem.deleteMany({ where: { ownerId: owner.id } });
      await app.prisma.creative.deleteMany({ where: { ownerId: owner.id } });
      await app.prisma.user.delete({ where: { id: owner.id } });
    }
    await closeTestApp(app);
  });

  /** The operator's house items with their creative html, width and height. */
  async function houseItems() {
    const owner = await app.prisma.user.findUnique({ where: { email: OPERATOR_EMAIL } });
    assert.ok(owner, "the seed did not create the operator account");
    const items = await app.prisma.lineItem.findMany({
      where: { ownerId: owner.id, name: { startsWith: NAME_PREFIX } },
      include: { creative: { select: { html: true, width: true, height: true } } },
    });
    return items;
  }

  function assertPublished(items: Awaited<ReturnType<typeof houseItems>>): void {
    assert.equal(items.length, HOUSE_AD_SIZES.length, "one house item per size");
    for (const size of HOUSE_AD_SIZES) {
      const item = items.find((i) => i.name === `${NAME_PREFIX} ${size}`);
      assert.ok(item, `no house item for ${size}`);
      assert.deepEqual(item.sizes, [size], `${size} sizes`);
      assert.equal(item.adType, "banner", `${size} adType`);
      assert.equal(item.active, true, `${size} is not active`);
      assert.equal(item.minCpm, HOUSE_CPM, `${size} minCpm`);
      assert.equal(item.maxCpm, HOUSE_CPM, `${size} maxCpm`);
      assert.deepEqual(item.geo, [], `${size} geo targeting`);
      assert.equal(item.frequencyPerDay, null, `${size} frequency cap`);
      assert.equal(item.creative.html, houseAdHtml(size), `${size} creative html`);
    }
  }

  test("an empty database gets one house ad per size", async () => {
    await seed();
    const items = await houseItems();
    assertPublished(items);
    assert.equal(await app.prisma.creative.count(), HOUSE_AD_SIZES.length, "one creative per size");
    for (const item of items) {
      const [w, h] = (item.sizes[0] ?? "").split("x").map(Number);
      assert.equal(item.creative.width, w, `${item.name} width`);
      assert.equal(item.creative.height, h, `${item.name} height`);
    }
  });

  test("older house ads are updated in place, also on a second run", async () => {
    const owner = await app.prisma.user.create({
      data: { email: OPERATOR_EMAIL, passwordHash: "not-used" },
    });
    const before = new Map<string, { id: string; creativeId: string }>();
    for (const size of HOUSE_AD_SIZES) {
      const [w, h] = size.split("x").map(Number);
      const creative = await app.prisma.creative.create({
        data: {
          ownerId: owner.id,
          filename: "",
          url: "",
          mime: "text/html",
          html: OLD_HTML,
          width: w ?? 0,
          height: h ?? 0,
        },
      });
      const item = await app.prisma.lineItem.create({
        data: {
          ownerId: owner.id,
          name: `${NAME_PREFIX} ${size}`,
          // Wrong on purpose: the seed resets them
          sizes: ["1x1"],
          adType: "video",
          // Targeting and a cap, as an item made by hand under this name may have: reset by the seed
          geo: ["DE"],
          frequencyPerDay: 3,
          minCpm: 5,
          maxCpm: 5,
          creativeId: creative.id,
          active: false,
        },
      });
      before.set(item.name, { id: item.id, creativeId: creative.id });
    }

    await seed();
    await seed();

    const items = await houseItems();
    assertPublished(items);
    for (const item of items) {
      assert.deepEqual(
        { id: item.id, creativeId: item.creativeId },
        before.get(item.name),
        `${item.name} was replaced, not updated`,
      );
    }
    assert.equal(await app.prisma.creative.count(), HOUSE_AD_SIZES.length, "no extra creatives");
  });

  test("a duplicated name: every item of it is updated, the one /api/bid serves included", async () => {
    await seed();
    const [size] = HOUSE_AD_SIZES;
    const name = `${NAME_PREFIX} ${size}`;
    const seeded = await app.prisma.lineItem.findFirstOrThrow({ where: { name } });
    // A newer copy made by hand (old html, own CPM and targeting, paused). Once it is active at the
    // house CPM, /api/bid serves it over the seeded one: equal CPM goes to the newest
    const copy = await app.prisma.creative.create({
      data: { ownerId: seeded.ownerId, filename: "", url: "", mime: "text/html", html: OLD_HTML },
    });
    const newer = await app.prisma.lineItem.create({
      data: {
        ownerId: seeded.ownerId,
        name,
        sizes: [size],
        adType: "banner",
        geo: ["DE"],
        frequencyPerDay: 3,
        minCpm: 5,
        maxCpm: 5,
        creativeId: copy.id,
        active: false,
      },
    });

    await seed();

    const items = await app.prisma.lineItem.findMany({
      where: { name },
      include: { creative: { select: { html: true } } },
    });
    assert.deepEqual(
      items.map((i) => i.id).sort(),
      [seeded.id, newer.id].sort(),
      "both items kept",
    );
    for (const item of items) {
      assert.equal(item.active, true, `${item.id} is not active`);
      assert.equal(item.maxCpm, HOUSE_CPM, `${item.id} maxCpm`);
      assert.deepEqual(item.geo, [], `${item.id} geo targeting`);
      assert.equal(item.frequencyPerDay, null, `${item.id} frequency cap`);
      assert.equal(item.creative.html, houseAdHtml(size), `${item.id} creative html`);
    }
  });
});
