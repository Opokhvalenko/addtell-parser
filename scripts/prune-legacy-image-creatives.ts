/**
 * Removes image ads from before images moved into the database. Their creatives point at files
 * under `/uploads/` on the old host's disk, which no longer exist, so they can never show.
 * Also removes stored images whose creative is gone.
 *
 *   npm run prune:legacy-images                    local database, only prints what it would do
 *   npm run prune:legacy-images -- --apply         local database, deletes
 *   npm run prune:legacy-images -- --yes [--apply] any other host (production)
 */
import { PrismaClient } from "@prisma/client";
import { assertWritableDatabase } from "./lib/database-target.js";

const SCRIPT = "prune-legacy-images";
const LEGACY_URL_PREFIX = "/uploads/";

function report(line: string): void {
  process.stdout.write(`${SCRIPT}: ${line}\n`);
}

async function main(): Promise<void> {
  assertWritableDatabase(SCRIPT);
  const apply = process.argv.includes("--apply");

  const prisma = new PrismaClient();
  try {
    const legacy = await prisma.creative.findMany({
      where: { url: { startsWith: LEGACY_URL_PREFIX } },
      select: { id: true, ownerId: true },
    });
    const creativeIds = legacy.map((creative) => creative.id);
    const lineItems = await prisma.lineItem.count({ where: { creativeId: { in: creativeIds } } });

    const perOwner = new Map<string, number>();
    for (const { ownerId } of legacy) perOwner.set(ownerId, (perOwner.get(ownerId) ?? 0) + 1);
    report(`${legacy.length} old image creatives, ${lineItems} line items use them`);
    for (const [ownerId, count] of perOwner) report(`  owner ${ownerId}: ${count} creatives`);

    // An image row whose creative was deleted outside Prisma (no cascade) is only dead weight
    const images = await prisma.creativeImage.findMany({ select: { id: true, creativeId: true } });
    const existing = new Set(
      (
        await prisma.creative.findMany({
          where: { id: { in: images.map((image) => image.creativeId) } },
          select: { id: true },
        })
      ).map((creative) => creative.id),
    );
    const orphanIds = images.filter((image) => !existing.has(image.creativeId)).map((i) => i.id);
    report(`${orphanIds.length} stored images without a creative`);

    if (!apply) {
      report("dry run: nothing deleted (add --apply to delete)");
      return;
    }
    // Line items first: a creative is never deleted while a line item still points at it
    const removedItems = await prisma.lineItem.deleteMany({
      where: { creativeId: { in: creativeIds } },
    });
    const removedCreatives = await prisma.creative.deleteMany({
      where: { id: { in: creativeIds } },
    });
    const removedImages = await prisma.creativeImage.deleteMany({
      where: { id: { in: orphanIds } },
    });
    report(
      `deleted ${removedItems.count} line items, ${removedCreatives.count} creatives, ${removedImages.count} orphan images`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

await main();
