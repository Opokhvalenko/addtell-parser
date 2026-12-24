/**
 * Publishes the house ads (`house-ads.ts`): one HTML ad per slot size, shown in every slot no
 * pricier (or equally priced newer) line item of our ad server takes; the site always picks our
 * bid over Prebid's. Owned by the operator account (the first email in PUBLIC_AD_OWNER_EMAILS).
 * Safe to run again: every existing item of that name is updated in place, not duplicated, so a
 * new creative reaches prod by running this once more.
 *
 *   npm run seed:demo-ads              local database only
 *   npm run seed:demo-ads -- --yes     any other host (production): asks for nothing else
 */
import { randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { hash } from "argon2";
import { assertDemoIsNotOperator, publicOwnerEmails } from "../src/config/accounts.js";
import { sanitizeCreativeHtml } from "../src/modules/adserver/creative.js";
import { HOUSE_AD_CPM, HOUSE_AD_SIZES, houseAdHtml } from "../src/modules/adserver/house-ads.js";
import { firstSize } from "../src/modules/adserver/service/create.js";
import { assertWritableDatabase, failWith } from "./lib/database-target.js";

const NAME_PREFIX = "AdTell demo";
/** The line item name of one size: the key the seed updates by. */
const itemName = (size: string): string => `${NAME_PREFIX} ${size}`;

const SCRIPT = "seed-demo-ads";
// A declaration, not an arrow: TypeScript narrows only after calls to declared `never` functions
function fail(message: string): never {
  return failWith(SCRIPT, message);
}

async function main(): Promise<void> {
  assertWritableDatabase(SCRIPT);

  // Same parsing and the same demo/operator rule as the server
  const accounts = {
    PUBLIC_AD_OWNER_EMAILS: process.env.PUBLIC_AD_OWNER_EMAILS ?? "",
    DEMO_ACCOUNT_EMAIL: process.env.DEMO_ACCOUNT_EMAIL ?? "",
  };
  try {
    assertDemoIsNotOperator(accounts);
  } catch (error: unknown) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const email = publicOwnerEmails(accounts)[0];
  if (!email) fail("PUBLIC_AD_OWNER_EMAILS is empty: set the operator email first");

  const prisma = new PrismaClient();
  try {
    const owner =
      // Exact lower-case match, the same lookup /api/bid uses (registration stores lower case)
      (await prisma.user.findUnique({ where: { email }, select: { id: true } })) ??
      // Nobody signs in as the operator: the password is random and never shown
      (await prisma.user.create({
        data: { email, passwordHash: await hash(randomBytes(32).toString("hex")) },
        select: { id: true },
      }));

    for (const size of HOUSE_AD_SIZES) {
      const { w, h } = firstSize([size]);
      const name = itemName(size);
      const html = sanitizeCreativeHtml(houseAdHtml(size));
      // Every item of that name: /api/bid serves the newest of equal CPM, so none may keep old copy
      const existing = await prisma.lineItem.findMany({
        where: { ownerId: owner.id, name },
        select: { id: true, creativeId: true },
      });
      for (const item of existing) {
        await prisma.creative.update({ where: { id: item.creativeId }, data: { html } });
        await prisma.lineItem.update({
          where: { id: item.id },
          data: {
            sizes: [size],
            adType: "banner",
            // An item created by hand under this name may carry targeting or a cap
            geo: [],
            frequencyPerDay: null,
            active: true,
            minCpm: HOUSE_AD_CPM,
            maxCpm: HOUSE_AD_CPM,
          },
        });
      }
      if (existing.length > 0) continue;
      const creative = await prisma.creative.create({
        data: {
          ownerId: owner.id,
          filename: "",
          url: "",
          mime: "text/html",
          html,
          width: w,
          height: h,
        },
        select: { id: true },
      });
      await prisma.lineItem.create({
        data: {
          ownerId: owner.id,
          name,
          sizes: [size],
          adType: "banner",
          geo: [],
          minCpm: HOUSE_AD_CPM,
          maxCpm: HOUSE_AD_CPM,
          creativeId: creative.id,
          active: true,
        },
      });
    }

    // Only the names this seed owns; a duplicated name counts once per item
    const names = HOUSE_AD_SIZES.map(itemName);
    const count = await prisma.lineItem.count({
      where: { ownerId: owner.id, name: { in: names }, active: true },
    });
    process.stdout.write(`seed-demo-ads: ${count} house ad line items are published\n`);
  } finally {
    await prisma.$disconnect();
  }
}

await main();
