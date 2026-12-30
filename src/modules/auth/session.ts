import { createHash, randomBytes } from "node:crypto";
import type { CookieSerializeOptions } from "@fastify/cookie";
import type { FastifyInstance, FastifyReply } from "fastify";
import { secureCookies } from "../../utils/cookie-options.js";
import { normalizeEmail } from "./service.js";

export const ACCESS_TOKEN_TYPE = "access";
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;
/**
 * A demo session is an access token only, so nobody can end or replay another visitor's
 * session of the shared account. Two hours, like a demo visitor's own ads
 * (`DEMO_VISITOR_AD_TTL_MS`): the ads live as long as the session that made them.
 */
export const DEMO_SESSION_TTL_SECONDS = 2 * 60 * 60;
export const REFRESH_COOKIE = "refresh";
/** The refresh cookie is sent only to the auth routes, never to the rest of the API. */
export const REFRESH_COOKIE_PATH = "/api/auth";
const REFRESH_TOKEN_BYTES = 32;
/**
 * Two tabs of one browser may refresh at the same moment with the same cookie: the loser
 * presents a token revoked a few seconds ago. That is not theft, so it only fails and leaves the
 * cookies alone (the browser already holds the winner's new ones) instead of revoking every
 * session.
 */
const REUSE_GRACE_SECONDS = 30;
const MS_PER_SECOND = 1000;

export type SessionUser = { id: string; email: string };
export type AccessPayload = SessionUser & { tokenType: typeof ACCESS_TOKEN_TYPE };

type CookieConfig = { JWT_COOKIE?: string; NODE_ENV?: string; COOKIE_SECURE?: string };

export function accessCookieName(app: FastifyInstance): string {
  return (app.config as CookieConfig).JWT_COOKIE ?? "token";
}

/**
 * Same-origin cookies: the frontend reaches the API through its own domain (Vercel rewrite),
 * so `SameSite=Lax` works and cross-site requests never carry the session.
 */
function baseCookieOptions(app: FastifyInstance): CookieSerializeOptions {
  const cfg = app.config as CookieConfig;
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: secureCookies(cfg),
    signed: true,
  };
}

/** SHA-256, not bcrypt/argon2: the token is 256 random bits, so a fast hash is enough. */
export function hashRefreshToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Signs an access token valid for `ttlSeconds` and sets it as the access cookie. */
async function setAccessCookie(
  app: FastifyInstance,
  reply: FastifyReply,
  user: SessionUser,
  ttlSeconds: number,
): Promise<void> {
  const payload: AccessPayload = { id: user.id, email: user.email, tokenType: ACCESS_TOKEN_TYPE };
  const accessToken = await reply.jwtSign(payload, { expiresIn: ttlSeconds });
  reply.setCookie(accessCookieName(app), accessToken, {
    ...baseCookieOptions(app),
    path: "/",
    maxAge: ttlSeconds,
  });
}

/** Issues a new access token and a new refresh token for the user and sets both cookies. */
export async function startSession(
  app: FastifyInstance,
  reply: FastifyReply,
  user: SessionUser,
): Promise<void> {
  const refreshToken = randomBytes(REFRESH_TOKEN_BYTES).toString("base64url");
  const now = Date.now();
  await app.prisma.refreshToken.deleteMany({
    where: { userId: user.id, expiresAt: { lt: new Date(now) } },
  });
  await app.prisma.refreshToken.create({
    data: {
      userId: user.id,
      tokenHash: hashRefreshToken(refreshToken),
      expiresAt: new Date(now + REFRESH_TOKEN_TTL_SECONDS * MS_PER_SECOND),
      // Explicit null: on MongoDB an unset optional field is missing, and `revokedAt: null`
      // filters (used for atomic rotation and revocation) would never match it
      revokedAt: null,
    },
  });

  await setAccessCookie(app, reply, user, ACCESS_TOKEN_TTL_SECONDS);
  reply.setCookie(REFRESH_COOKIE, refreshToken, {
    ...baseCookieOptions(app),
    path: REFRESH_COOKIE_PATH,
    maxAge: REFRESH_TOKEN_TTL_SECONDS,
  });
}

/**
 * A session of the shared demo account: an access token only, nothing stored. A refresh
 * cookie left in the browser (e.g. of a regular account) is cleared.
 */
export async function startDemoSession(
  app: FastifyInstance,
  reply: FastifyReply,
  user: SessionUser,
): Promise<void> {
  await setAccessCookie(app, reply, user, DEMO_SESSION_TTL_SECONDS);
  reply.clearCookie(REFRESH_COOKIE, { ...baseCookieOptions(app), path: REFRESH_COOKIE_PATH });
}

/** True for the account named by `DEMO_ACCOUNT_EMAIL`; false when no demo is configured. */
function isDemoAccount(app: FastifyInstance, email: string): boolean {
  const demo = app.config.DEMO_ACCOUNT_EMAIL;
  if (!demo) return false;
  return normalizeEmail(email) === normalizeEmail(demo);
}

async function revokeAllSessions(app: FastifyInstance, userId: string): Promise<void> {
  await app.prisma.refreshToken.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

/**
 * `lost_race`: the token was revoked a moment ago, as a rule by a parallel refresh, so the
 * cookies in the browser may already be the new ones and must stay (a sign-out moments ago looks
 * the same). `refused`: the token gives no session any more.
 */
export type RotateResult =
  { outcome: "renewed"; user: SessionUser } | { outcome: "lost_race" } | { outcome: "refused" };

/**
 * Exchanges a refresh token for a new session. The old token is revoked with a conditional
 * update, so of two parallel requests with the same token only one succeeds. Presenting a
 * token revoked earlier than the grace period means it was stolen or replayed: every session
 * of the user is revoked. A refresh token of the demo account (left by older versions, or
 * from a password login to it) is revoked and gives no session, and its replay revokes
 * nothing else, as the account is shared.
 */
export async function rotateSession(
  app: FastifyInstance,
  reply: FastifyReply,
  refreshToken: string,
): Promise<RotateResult> {
  const stored = await app.prisma.refreshToken.findUnique({
    where: { tokenHash: hashRefreshToken(refreshToken) },
    include: { user: { select: { id: true, email: true } } },
  });
  if (!stored) return { outcome: "refused" };
  const isDemo = isDemoAccount(app, stored.user.email);

  if (stored.revokedAt) {
    if (isDemo) return { outcome: "refused" };
    const revokedFor = Date.now() - stored.revokedAt.getTime();
    if (revokedFor <= REUSE_GRACE_SECONDS * MS_PER_SECOND) return { outcome: "lost_race" };
    await revokeAllSessions(app, stored.userId);
    return { outcome: "refused" };
  }
  if (stored.expiresAt.getTime() <= Date.now()) return { outcome: "refused" };

  const { count } = await app.prisma.refreshToken.updateMany({
    where: { id: stored.id, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (isDemo) return { outcome: "refused" };
  if (count !== 1) return { outcome: "lost_race" };

  await startSession(app, reply, stored.user);
  return { outcome: "renewed", user: stored.user };
}

/** Revokes the refresh token (if any) and clears both cookies. */
export async function endSession(
  app: FastifyInstance,
  reply: FastifyReply,
  refreshToken: string | undefined,
): Promise<void> {
  if (refreshToken) {
    await app.prisma.refreshToken.updateMany({
      where: { tokenHash: hashRefreshToken(refreshToken), revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }
  clearSessionCookies(app, reply);
}

export function clearSessionCookies(app: FastifyInstance, reply: FastifyReply): void {
  const base = baseCookieOptions(app);
  reply.clearCookie(accessCookieName(app), { ...base, path: "/" });
  reply.clearCookie(REFRESH_COOKIE, { ...base, path: REFRESH_COOKIE_PATH });
}
