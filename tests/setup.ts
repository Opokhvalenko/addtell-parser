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

/**
 * Replaces one method of a Prisma delegate (e.g. `app.prisma.lineItem`, "findMany") for a test
 * and returns the function that puts the original back. Delegates are proxies, which
 * node:test's `mock.method` cannot wrap. The stub returns a plain Promise where Prisma types a
 * PrismaPromise: the routes only await it (never batch it in `$transaction`), so it is set
 * through `Reflect.set` instead of a type cast.
 */
export function stubQuery<T extends object>(
  delegate: T,
  method: keyof T & string,
  impl: () => Promise<unknown>,
): () => void {
  const original: unknown = delegate[method];
  if (typeof original !== "function") throw new Error(`stubQuery: ${method} is not a query method`);
  // A proxy can refuse the write; the test would then hit the real database and fail unclearly
  if (!Reflect.set(delegate, method, impl)) throw new Error(`stubQuery: cannot replace ${method}`);
  return () => {
    // The same function object goes back, so the delegate behaves exactly as before
    if (!Reflect.set(delegate, method, original)) {
      throw new Error(`stubQuery: cannot restore ${method}`);
    }
  };
}

export async function closeTestApp(app: FastifyInstance): Promise<void> {
  if (app) {
    await app.close();
  }
}
