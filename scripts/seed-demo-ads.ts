/**
 * Publishes the demo line items every visitor sees: one HTML ad per common slot size, owned by
 * the operator account (the first email in PUBLIC_AD_OWNER_EMAILS). Safe to run again: an
 * existing demo item is updated, not duplicated.
 *
 *   npm run seed:demo-ads              local database only
 *   npm run seed:demo-ads -- --yes     any other host (production): asks for nothing else
 */
import { randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { hash } from "argon2";
import { assertDemoIsNotOperator, publicOwnerEmails } from "../src/config/accounts.js";
import { sanitizeCreativeHtml } from "../src/modules/adserver/creative.js";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DEMO_CPM = 1;
const NAME_PREFIX = "AdTell demo";

const DEMO_SIZES = [
  { w: 300, h: 250, color: "#1f6f50" },
  { w: 728, h: 90, color: "#24507a" },
  { w: 970, h: 90, color: "#5b3f8c" },
  { w: 320, h: 50, color: "#8a4b16" },
  { w: 300, h: 600, color: "#7a2440" },
] as const;

function demoHtml(w: number, h: number, color: string): string {
  const size = `${w}x${h}`;
  return [
    `<div style="width:${w}px;height:${h}px;box-sizing:border-box;padding:8px;background:${color};`,
    "color:#fff;font-family:Arial,sans-serif;display:flex;flex-direction:column;",
    'justify-content:center;align-items:center;text-align:center;overflow:hidden">',
    `<strong>AdTell demo ad</strong><small>${size} · create your own after signing in</small>`,
    "</div>",
  ].join("");
}

function fail(message: string): never {
  process.stderr.write(`seed-demo-ads: ${message}\n`);
  process.exit(1);
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) fail("DATABASE_URL is not set");
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    fail("DATABASE_URL is not a valid URL");
  }
  // The local .env may point at production: writing there needs an explicit flag
  if (!LOCAL_HOSTS.has(host) && !process.argv.includes("--yes")) {
    fail("the database is not local; run again with --yes to write to it");
  }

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

    for (const { w, h, color } of DEMO_SIZES) {
      const size = `${w}x${h}`;
      const name = `${NAME_PREFIX} ${size}`;
      const html = sanitizeCreativeHtml(demoHtml(w, h, color));
      const existing = await prisma.lineItem.findFirst({
        where: { ownerId: owner.id, name },
        select: { id: true, creativeId: true },
      });
      if (existing) {
        await prisma.creative.update({ where: { id: existing.creativeId }, data: { html } });
        await prisma.lineItem.update({
          where: { id: existing.id },
          data: {
            sizes: [size],
            adType: "banner",
            active: true,
            minCpm: DEMO_CPM,
            maxCpm: DEMO_CPM,
          },
        });
        continue;
      }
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
          minCpm: DEMO_CPM,
          maxCpm: DEMO_CPM,
          creativeId: creative.id,
          active: true,
        },
      });
    }

    const count = await prisma.lineItem.count({
      where: { ownerId: owner.id, name: { startsWith: NAME_PREFIX }, active: true },
    });
    process.stdout.write(`seed-demo-ads: ${count} demo line items are published\n`);
  } finally {
    await prisma.$disconnect();
  }
}

await main();
