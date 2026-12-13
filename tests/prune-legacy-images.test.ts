import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { PNG_1X1 } from "./multipart.js";
import { closeTestApp, createTestApp, signInAs } from "./setup.js";

const run = promisify(execFile);
const SCRIPT = "scripts/prune-legacy-image-creatives.ts";
const BACKEND_ROOT = join(import.meta.dirname, "..");
const UNKNOWN_ID = "6b1802fd907550d4f0e5efee";

/** Runs the script in its own process; resolves with the exit code and output instead of throwing. */
async function prune(env: Record<string, string>, args: string[] = []) {
  try {
    const { stdout } = await run(process.execPath, ["--import", "tsx", SCRIPT, ...args], {
      cwd: BACKEND_ROOT,
      env: { PATH: process.env.PATH ?? "", ...env },
    });
    return { code: 0, stdout, stderr: "" };
  } catch (error: unknown) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    const stderr = error instanceof Error && "stderr" in error ? error.stderr : undefined;
    return {
      code: typeof code === "number" ? code : -1,
      stdout: "",
      stderr: typeof stderr === "string" ? stderr : "",
    };
  }
}

test("the prune refuses a remote database without --yes (and never connects)", async () => {
  const res = await prune({ DATABASE_URL: "mongodb+srv://user:pass@cluster.invalid/adtell" }, [
    "--apply",
  ]);
  assert.equal(res.code, 1, res.stderr);
  assert.match(res.stderr, /not local; run again with --yes/);
});

describe("prune of old disk images", () => {
  let app: FastifyInstance;
  let ownerId = "";
  const testDb = () => ({ DATABASE_URL: process.env.DATABASE_URL ?? "" });

  before(async () => {
    app = await createTestApp();
    await signInAs(app, "alice@example.com");
    ownerId = (await app.prisma.user.findFirstOrThrow({ where: { email: "alice@example.com" } }))
      .id;
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.lineItem.deleteMany();
    await app.prisma.creativeImage.deleteMany();
    await app.prisma.creative.deleteMany();

    const lineItem = (creativeId: string, name: string) =>
      app.prisma.lineItem.create({
        data: { ownerId, name, creativeId, sizes: ["300x250"], adType: "banner", geo: [] },
      });
    const old = await app.prisma.creative.create({
      data: {
        ownerId,
        filename: "gone.png",
        url: "/uploads/creatives/gone.png",
        mime: "image/png",
      },
    });
    await lineItem(old.id, "Old");
    const key = randomUUID();
    const current = await app.prisma.creative.create({
      data: {
        ownerId,
        filename: "",
        url: `/api/creative-images/${key}`,
        mime: "image/png",
        image: {
          create: { key, mime: "image/png", size: PNG_1X1.length, data: new Uint8Array(PNG_1X1) },
        },
      },
    });
    await lineItem(current.id, "Current");
    // An image left behind by a creative deleted outside Prisma
    await app.prisma.creativeImage.create({
      data: {
        key: randomUUID(),
        creativeId: UNKNOWN_ID,
        mime: "image/png",
        size: PNG_1X1.length,
        data: new Uint8Array(PNG_1X1),
      },
    });
  });

  test("a dry run reports and changes nothing", async () => {
    const res = await prune(testDb());
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /1 old image creatives, 1 line items use them/);
    assert.match(res.stdout, /1 stored images without a creative/);
    assert.match(res.stdout, /dry run/);
    assert.equal(await app.prisma.lineItem.count(), 2);
    assert.equal(await app.prisma.creative.count(), 2);
    assert.equal(await app.prisma.creativeImage.count(), 2);
  });

  test("--apply deletes the old ad and the orphan image, and keeps the current ad", async () => {
    const res = await prune(testDb(), ["--apply"]);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /deleted 1 line items, 1 creatives, 1 orphan images/);
    const items = await app.prisma.lineItem.findMany({ select: { name: true } });
    assert.deepEqual(items, [{ name: "Current" }]);
    assert.equal(await app.prisma.creative.count(), 1);
    assert.equal(await app.prisma.creativeImage.count(), 1);
  });
});
