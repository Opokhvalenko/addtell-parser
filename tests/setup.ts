import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { hashPassword } from "../src/modules/auth/service.js";
import { FREQUENCY_COUNTER_COLLECTION } from "../src/utils/mongo-ttl.js";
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
  await app.prisma.savedView.deleteMany();
  await app.prisma.user.deleteMany();

  return app;
}

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** A test app booted with extra environment values; the environment is restored even when boot fails. */
export async function createTestAppWithEnv(env: Record<string, string>): Promise<FastifyInstance> {
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    return await createTestApp();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** A test app whose `FEEDS_SOURCES` is `sources`. */
export function createTestAppWithSources(sources: string[]): Promise<FastifyInstance> {
  return createTestAppWithEnv({ FEEDS_SOURCES: sources.join(",") });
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
  // never[]: a stub may take the query arguments, typed as the method it replaces
  impl: (...args: never[]) => Promise<unknown>,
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

/**
 * Creates an account directly in the database. Open registration refuses operator and demo
 * emails, so tests (like the seed script) create those accounts this way.
 */
export async function createAccount(
  app: FastifyInstance,
  email: string,
  password: string,
): Promise<void> {
  await app.prisma.user.create({ data: { email, passwordHash: await hashPassword(password) } });
}

const TEST_PASSWORD = "password-123";

/** Signs into a database-created account (made on first use) and returns its session cookie. */
export async function signInAs(app: FastifyInstance, email: string): Promise<string> {
  if (!(await app.prisma.user.findUnique({ where: { email } }))) {
    await createAccount(app, email, TEST_PASSWORD);
  }
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email, password: TEST_PASSWORD },
  });
  if (res.statusCode !== 200) throw new Error(`signInAs ${email}: ${res.statusCode}`);
  return `token=${res.cookies.find((c) => c.name === "token")?.value ?? ""}`;
}

export async function closeTestApp(app: FastifyInstance): Promise<void> {
  if (app) {
    await app.close();
  }
}

/** A frequency cap counter as stored: `_id` is `<uid>:<lineItemId>:<window>`. */
export type FrequencyCounter = { _id: string; n: number; expiresAt: unknown };

/** Every frequency cap counter (the collection has no Prisma model). */
export async function frequencyCounters(app: FastifyInstance): Promise<FrequencyCounter[]> {
  const res = (await app.prisma.$runCommandRaw({
    find: FREQUENCY_COUNTER_COLLECTION,
    filter: {},
  })) as { cursor: { firstBatch: FrequencyCounter[] } };
  return res.cursor.firstBatch;
}

/** Bids counted against frequency caps: the sum of every counter. */
export async function countedBids(app: FastifyInstance): Promise<number> {
  return (await frequencyCounters(app)).reduce((sum, c) => sum + c.n, 0);
}

export async function clearFrequencyCounters(app: FastifyInstance): Promise<void> {
  await app.prisma.$runCommandRaw({
    delete: FREQUENCY_COUNTER_COLLECTION,
    deletes: [{ q: {}, limit: 0 }],
  });
}

/** Render's internal hop: the peer every production request comes from. */
const RENDER_PEER = "10.0.0.9";

/** `inject` options of a visitor (a public address) as Render passes the request on. */
export function throughRender(visitor: string) {
  return {
    remoteAddress: RENDER_PEER,
    headers: {
      "x-forwarded-for": `${visitor}, 172.68.1.1, ${RENDER_PEER}`,
      "cf-connecting-ip": visitor,
    },
  };
}
