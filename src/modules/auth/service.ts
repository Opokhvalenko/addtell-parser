import type { Prisma } from "@prisma/client";
import { argon2id, hash, verify } from "argon2";
import type { FastifyInstance } from "fastify";
import { reservedEmails } from "../../config/accounts.js";
import type { Semaphore } from "../../utils/semaphore.js";
import type { SessionUser } from "./session.js";

export class EmailTakenError extends Error {
  constructor() {
    super("Email already registered");
  }
}

export class InvalidCredentialsError extends Error {
  constructor() {
    super("Invalid credentials");
  }
}

function isPrismaKnownRequestError(e: unknown): e is Prisma.PrismaClientKnownRequestError {
  return !!e && typeof e === "object" && "code" in e;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

const KIB_PER_MIB = 1024;
/**
 * The cost every stored hash was made with (the library's defaults, written out so an upgrade
 * cannot change it): argon2id, 64 MiB, 3 passes, 4 lanes. A lower cost would need a rehash on
 * login; the memory is bounded instead by how many hashes run at once (`HASH_CONCURRENCY`).
 */
export const HASH_OPTIONS = {
  type: argon2id,
  memoryCost: 64 * KIB_PER_MIB,
  timeCost: 3,
  parallelism: 4,
} as const;

/** Not limited: scripts and tests call it. Routes go through `registerUser` / `loginUser`. */
export async function hashPassword(password: string): Promise<string> {
  return await hash(password, HASH_OPTIONS);
}

export async function verifyPassword(password: string, passwordHash: string): Promise<boolean> {
  try {
    return await verify(passwordHash, password);
  } catch {
    return false;
  }
}

/** Hash checked when the email is unknown, so login takes the same time for both cases. */
let dummyPasswordHash: Promise<string> | undefined;
function getDummyPasswordHash(): Promise<string> {
  if (!dummyPasswordHash) {
    const pending = hashPassword("timing-equalizer-password");
    dummyPasswordHash = pending;
    // A failed hash is not kept: the next login tries again instead of failing for good
    pending.catch(() => {
      if (dummyPasswordHash === pending) dummyPasswordHash = undefined;
    });
  }
  return dummyPasswordHash;
}

/** Computes the dummy hash at startup, so even the first unknown-email login is not faster. */
export async function warmUpLoginTiming(): Promise<void> {
  await getDummyPasswordHash();
}

/**
 * Exact lookup on the normalized email, which is how every account is stored. Never a
 * case-insensitive filter: on MongoDB Prisma sends that as a regex built from the typed text,
 * so `v.ctim@x.com` would find `victim@x.com`. Rows stored before normalization are lowercased
 * by `npm run migrate:lowercase-emails`.
 */
async function findUserByEmail(app: FastifyInstance, email: string) {
  return app.prisma.user.findUnique({ where: { email: normalizeEmail(email) } });
}

/**
 * `hashing` bounds the hashes running at once; when its queue is full it rejects with
 * `SemaphoreFullError` (the route answers 503), never with an invalid-credentials error.
 */
export async function registerUser(
  app: FastifyInstance,
  hashing: Semaphore,
  email: string,
  password: string,
): Promise<SessionUser> {
  // Same answer as a taken email: the reserved list is not revealed
  if (reservedEmails(app.config).has(normalizeEmail(email))) throw new EmailTakenError();
  if (await findUserByEmail(app, email)) throw new EmailTakenError();

  try {
    const user = await app.prisma.user.create({
      data: {
        email: normalizeEmail(email),
        passwordHash: await hashing.run(() => hashPassword(password)),
      },
      select: { id: true, email: true },
    });
    return user;
  } catch (error: unknown) {
    if (isPrismaKnownRequestError(error) && error.code === "P2002") throw new EmailTakenError();
    throw error;
  }
}

/** `hashing`: as for `registerUser`. */
export async function loginUser(
  app: FastifyInstance,
  hashing: Semaphore,
  email: string,
  password: string,
): Promise<SessionUser> {
  const user = await findUserByEmail(app, email);
  // Outside the semaphore: it is made once, and a place held while waiting for it could block
  const passwordHash = user?.passwordHash ?? (await getDummyPasswordHash());
  // Outside `verifyPassword`'s catch: a full queue must not read as a wrong password
  const isValid = await hashing.run(() => verifyPassword(password, passwordHash));
  if (!user || !isValid) throw new InvalidCredentialsError();
  return { id: user.id, email: user.email };
}

/**
 * The demo account named by `DEMO_ACCOUNT_EMAIL`, or null when no demo is configured. Only an
 * account created for the demo belongs there: whoever opens the site can act as it.
 */
export async function findDemoUser(app: FastifyInstance): Promise<SessionUser | null> {
  const email = app.config.DEMO_ACCOUNT_EMAIL;
  if (!email) return null;
  const user = await findUserByEmail(app, email);
  return user ? { id: user.id, email: user.email } : null;
}
