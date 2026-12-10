import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { assertLocalTestDatabase } from "./db-guard.js";

export async function createTestApp(): Promise<FastifyInstance> {
  // Before boot: Prisma and onReady hooks connect as soon as the app is built
  assertLocalTestDatabase(process.env.DATABASE_URL, process.env.NODE_ENV);

  const app = await buildApp({
    logger: { level: "silent" },
  });

  await app.ready();

  // Again on the values the app loaded. The app has connected by now, so this only protects
  // the wipe below; the check before buildApp() is the one that keeps it off remote hosts.
  try {
    assertLocalTestDatabase(app.config.DATABASE_URL, app.config.NODE_ENV);
  } catch (error) {
    await app.close();
    throw error;
  }

  // Clear database before each test
  // Children before parents: line items reference creatives
  await app.prisma.analyticsEvent.deleteMany();
  await app.prisma.lineItem.deleteMany();
  await app.prisma.creative.deleteMany();
  await app.prisma.feedItem.deleteMany();
  await app.prisma.feed.deleteMany();
  await app.prisma.refreshToken.deleteMany();
  await app.prisma.user.deleteMany();

  return app;
}

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** A test app whose `FEEDS_SOURCES` is `sources`; the environment is restored even when boot fails. */
export async function createTestAppWithSources(sources: string[]): Promise<FastifyInstance> {
  const previous = process.env.FEEDS_SOURCES;
  process.env.FEEDS_SOURCES = sources.join(",");
  try {
    return await createTestApp();
  } finally {
    if (previous === undefined) delete process.env.FEEDS_SOURCES;
    else process.env.FEEDS_SOURCES = previous;
  }
}

export async function closeTestApp(app: FastifyInstance): Promise<void> {
  if (app) {
    await app.close();
  }
}
