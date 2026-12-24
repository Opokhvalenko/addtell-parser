import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import {
  hashRefreshToken,
  REFRESH_COOKIE,
  REFRESH_COOKIE_PATH,
  REFRESH_TOKEN_TTL_SECONDS,
} from "../src/modules/auth/session.js";
import { closeTestApp, createAccount, createTestApp, MINUTE_MS } from "./setup.js";

const DEMO_EMAIL = "demo@example.com";
const TEST_EMAIL_LIMIT = 2;
/** A demo session is an access token only, valid for 2 hours. */
const DEMO_SESSION_SECONDS = 2 * 60 * 60;
/** The cap the old code kept: more sign-ins than this used to evict the oldest sessions. */
const OLD_DEMO_SESSION_CAP = 100;
const OTHER_DEMO_SIGN_INS = OLD_DEMO_SESSION_CAP + 10;
/** Refresh rows the old code left behind (demo sessions started before the deploy). */
const LEGACY_DEMO_ROWS = 3;
/** Revoked longer ago than the 30 s grace period: a replay, not a parallel refresh. */
const GRACE_EXPIRED_MS = MINUTE_MS;
const TEST_DEMO_LIMIT = 2;
const MS_PER_SECOND = 1000;
const SECONDS_IN_PAST = 1;
const REFRESH_TOKEN_BYTES = 32;

/** Builds an app with the given variables set only while it starts. */
async function appWith(env: Record<string, string>): Promise<FastifyInstance> {
  const previous = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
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

const demoLogin = (app: FastifyInstance) =>
  app.inject({ method: "POST", url: "/api/auth/demo", payload: {} });

const cookie = (res: Awaited<ReturnType<typeof demoLogin>>, name: string) =>
  res.cookies.find((c) => c.name === name)?.value ?? "";

const userId = async (target: FastifyInstance, email: string): Promise<string> => {
  const user = await target.prisma.user.findUniqueOrThrow({ where: { email } });
  return user.id;
};

/**
 * A refresh row as the old code wrote it (live, or revoked `revokedAgoMs` ago) and its signed
 * cookie value.
 */
async function seedRefreshRow(
  target: FastifyInstance,
  ownerId: string,
  revokedAgoMs?: number,
): Promise<{ id: string; cookie: string }> {
  const raw = randomBytes(REFRESH_TOKEN_BYTES).toString("base64url");
  const now = Date.now();
  const row = await target.prisma.refreshToken.create({
    data: {
      userId: ownerId,
      tokenHash: hashRefreshToken(raw),
      expiresAt: new Date(now + REFRESH_TOKEN_TTL_SECONDS * MS_PER_SECOND),
      revokedAt: revokedAgoMs === undefined ? null : new Date(now - revokedAgoMs),
    },
  });
  return { id: row.id, cookie: target.signCookie(raw) };
}

const isRevoked = async (target: FastifyInstance, id: string): Promise<boolean> => {
  const row = await target.prisma.refreshToken.findUniqueOrThrow({ where: { id } });
  return row.revokedAt !== null;
};

const refreshWith = (target: FastifyInstance, refreshCookie?: string) =>
  target.inject({
    method: "POST",
    url: "/api/auth/refresh",
    ...(refreshCookie ? { cookies: { [REFRESH_COOKIE]: refreshCookie } } : {}),
  });

const meWith = (target: FastifyInstance, accessCookie: string) =>
  target.inject({ method: "GET", url: "/api/auth/me", cookies: { token: accessCookie } });

/** True when the response clears the cookie: empty value and an expiry in the past. */
function clears(res: LightMyRequestResponse, name: string, path: string): boolean {
  const set = res.cookies.find((c) => c.name === name);
  if (!set || set.value !== "" || set.path !== path) return false;
  const expired = set.expires !== undefined && set.expires.getTime() <= Date.now();
  return expired || set.maxAge === 0;
}

describe("demo sign-in: POST /api/auth/demo", () => {
  let app: FastifyInstance;

  async function resetUsers(target: FastifyInstance) {
    // A demo sign-in now creates the sample ads: children before their owner
    await target.prisma.lineItem.deleteMany();
    await target.prisma.creative.deleteMany();
    await target.prisma.refreshToken.deleteMany();
    await target.prisma.user.deleteMany();
  }

  describe("without DEMO_ACCOUNT_EMAIL", () => {
    before(async () => {
      // Explicitly empty: a value in a local .env must not turn the demo on here
      app = await appWith({ DEMO_ACCOUNT_EMAIL: "" });
    });
    after(async () => {
      await closeTestApp(app);
    });

    test("there is no demo: 404 and no session", async () => {
      await resetUsers(app);
      await app.inject({
        method: "POST",
        url: "/api/auth/register",
        payload: { email: DEMO_EMAIL, password: "password-123" },
      });
      const res = await demoLogin(app);
      assert.equal(res.statusCode, 404);
      assert.equal(cookie(res, "token"), "");
    });

    test("an account that is no longer the demo gets the regular reuse detection", async () => {
      await resetUsers(app);
      await createAccount(app, DEMO_EMAIL, "private-demo-password");
      const ownerId = await userId(app, DEMO_EMAIL);
      const replayed = await seedRefreshRow(app, ownerId, GRACE_EXPIRED_MS);
      const live = await seedRefreshRow(app, ownerId);

      assert.equal((await refreshWith(app, replayed.cookie)).statusCode, 401, "replay refused");
      assert.equal(await isRevoked(app, live.id), true, "a replay revokes every session");
    });

    test("an account that is no longer the demo refreshes like any other", async () => {
      await resetUsers(app);
      await createAccount(app, DEMO_EMAIL, "private-demo-password");
      const live = await seedRefreshRow(app, await userId(app, DEMO_EMAIL));

      const rotated = await refreshWith(app, live.cookie);
      assert.equal(rotated.statusCode, 200, "rotation works");
      assert.ok(cookie(rotated, REFRESH_COOKIE), "a new refresh cookie");
    });
  });

  test("after the demo email changes, the former demo account refreshes like any other", async () => {
    const changed = await appWith({ DEMO_ACCOUNT_EMAIL: "new-demo@example.com" });
    try {
      await createAccount(changed, DEMO_EMAIL, "private-demo-password");
      const live = await seedRefreshRow(changed, await userId(changed, DEMO_EMAIL));
      assert.equal((await refreshWith(changed, live.cookie)).statusCode, 200, "rotation works");
    } finally {
      await changed.prisma.refreshToken.deleteMany();
      await changed.prisma.user.deleteMany();
      await closeTestApp(changed);
    }
  });

  test("an empty DEMO_ACCOUNT_EMAIL starts the server with the demo off; a malformed one does not start", async () => {
    const empty = await appWith({ DEMO_ACCOUNT_EMAIL: "" });
    try {
      assert.equal((await demoLogin(empty)).statusCode, 404);
    } finally {
      await closeTestApp(empty);
    }
    await assert.rejects(appWith({ DEMO_ACCOUNT_EMAIL: "not-an-email" }), /DEMO_ACCOUNT_EMAIL/);
  });

  test("demo sign-ins are limited per client: the one over the limit gets 429", async () => {
    const limited = await appWith({
      DEMO_ACCOUNT_EMAIL: DEMO_EMAIL,
      AUTH_RATE_LIMIT_MAX: String(TEST_DEMO_LIMIT),
    });
    try {
      await createAccount(limited, DEMO_EMAIL, "private-demo-password");
      for (let i = 0; i < TEST_DEMO_LIMIT; i++) {
        assert.equal((await demoLogin(limited)).statusCode, 200, `sign-in ${i + 1}`);
      }
      assert.equal((await demoLogin(limited)).statusCode, 429, "over the limit");
    } finally {
      await limited.prisma.lineItem.deleteMany();
      await limited.prisma.creative.deleteMany();
      await limited.prisma.user.deleteMany();
      await closeTestApp(limited);
    }
  });

  // The demo email may be written in any case in the config; the account is stored lower case
  test("a demo email configured in upper case is still the demo for an old refresh token", async () => {
    const upper = await appWith({ DEMO_ACCOUNT_EMAIL: DEMO_EMAIL.toUpperCase() });
    try {
      await createAccount(upper, DEMO_EMAIL, "private-demo-password");
      const demoId = await userId(upper, DEMO_EMAIL);
      const replayed = await seedRefreshRow(upper, demoId, GRACE_EXPIRED_MS);
      const live = await seedRefreshRow(upper, demoId);

      assert.equal((await refreshWith(upper, replayed.cookie)).statusCode, 401, "replay refused");
      assert.equal(await isRevoked(upper, live.id), false, "another visitor's row untouched");
      assert.equal((await refreshWith(upper, live.cookie)).statusCode, 401, "no demo refresh");
      assert.equal(await isRevoked(upper, live.id), true, "the presented row is revoked");
    } finally {
      await upper.prisma.refreshToken.deleteMany();
      await upper.prisma.user.deleteMany();
      await closeTestApp(upper);
    }
  });

  describe("with DEMO_ACCOUNT_EMAIL", () => {
    before(async () => {
      app = await appWith({
        DEMO_ACCOUNT_EMAIL: DEMO_EMAIL,
        AUTH_EMAIL_RATE_LIMIT_MAX: String(TEST_EMAIL_LIMIT),
      });
    });
    after(async () => {
      await closeTestApp(app);
    });
    beforeEach(async () => {
      await resetUsers(app);
    });
    afterEach(async () => {
      await resetUsers(app);
    });

    // Open registration refuses the demo email; the operator creates the account directly
    const createDemoAccount = () => createAccount(app, DEMO_EMAIL, "private-demo-password");

    test("the account does not exist yet: 404", async () => {
      assert.equal((await demoLogin(app)).statusCode, 404);
    });

    test("signs into the demo account without a password; the session works", async () => {
      await createDemoAccount();
      const res = await demoLogin(app);
      assert.equal(res.statusCode, 200);
      assert.equal((res.json() as { email: string }).email, DEMO_EMAIL);
      assert.equal("token" in (res.json() as object), false, "no token in the body");

      const me = await app.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: { cookie: `token=${cookie(res, "token")}` },
      });
      assert.equal(me.statusCode, 200);
      assert.equal((me.json() as { email: string }).email, DEMO_EMAIL);
    });

    // ABE-R32: read as a regex, the dot in the demo email matches any character
    test("only the account with exactly the demo email is the demo, not a look-alike", async () => {
      const lookalike = DEMO_EMAIL.replace(".", "X");
      await createAccount(app, lookalike, "someone-elses-password");
      assert.equal((await demoLogin(app)).statusCode, 404);

      await createDemoAccount();
      const res = await demoLogin(app);
      assert.equal(res.statusCode, 200);
      assert.equal((res.json() as { email: string }).email, DEMO_EMAIL);
    });

    test("a form on another site cannot sign its visitors into the demo (login CSRF)", async () => {
      await createDemoAccount();
      // What an HTML form can send cross-site without a preflight: no body, text/plain, urlencoded
      const forged = [
        {},
        { headers: { "content-type": "text/plain" }, payload: "{}" },
        { headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "a=1" },
      ];
      for (const request of forged) {
        const res = await app.inject({ method: "POST", url: "/api/auth/demo", ...request });
        assert.ok(
          [400, 415].includes(res.statusCode),
          `${JSON.stringify(request)} → ${res.statusCode}`,
        );
        assert.equal(cookie(res, "token"), "", "no session cookie");
      }
    });

    test("failed password logins that lock /login do not lock the demo button", async () => {
      await createDemoAccount();
      for (let i = 0; i <= TEST_EMAIL_LIMIT; i++) {
        await app.inject({
          method: "POST",
          url: "/api/auth/login",
          payload: { email: DEMO_EMAIL, password: "wrong-password-1" },
        });
      }
      const locked = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: DEMO_EMAIL, password: "wrong-password-1" },
      });
      assert.equal(locked.statusCode, 429);
      assert.equal((await demoLogin(app)).statusCode, 200);
    });

    test("a demo session is a 2-hour access token only: no refresh token, nothing stored", async () => {
      await createDemoAccount();
      const res = await demoLogin(app);
      assert.equal(res.statusCode, 200);

      const access = res.cookies.find((c) => c.name === "token");
      assert.ok(access, "access cookie set");
      assert.equal(access.maxAge, DEMO_SESSION_SECONDS, "access cookie Max-Age");
      assert.equal(access.path, "/", "access cookie path");
      assert.equal(access.httpOnly, true, "access cookie HttpOnly");
      assert.equal(String(access.sameSite).toLowerCase(), "lax", "access cookie SameSite");
      const jwt = app.unsignCookie(access.value);
      assert.ok(jwt.valid && jwt.value, "access cookie signed");
      const payload = app.jwt.decode<{ exp: number; iat: number; tokenType: string }>(jwt.value);
      assert.ok(payload, "access token decodes");
      assert.equal(payload.exp - payload.iat, DEMO_SESSION_SECONDS, "JWT lifetime = Max-Age");
      assert.equal(payload.tokenType, "access", "an access token");

      assert.ok(clears(res, REFRESH_COOKIE, REFRESH_COOKIE_PATH), "refresh cookie cleared");
      assert.equal(await app.prisma.refreshToken.count(), 0, "no refresh row stored");
    });

    // BE14-12: the old global cap deleted the oldest sessions, so anyone could push others out
    test("other demo sign-ins never end a visitor's session; old rows are left alone", async () => {
      await createDemoAccount();
      const demoId = await userId(app, DEMO_EMAIL);
      const legacy = [];
      for (let i = 0; i < LEGACY_DEMO_ROWS; i++) legacy.push(await seedRefreshRow(app, demoId));

      const visitor = await demoLogin(app);
      for (let i = 0; i < OTHER_DEMO_SIGN_INS; i++) {
        assert.equal((await demoLogin(app)).statusCode, 200, `other sign-in ${i + 1}`);
      }

      // /me only checks the JWT; the rows below are what prove nothing was evicted
      const me = await meWith(app, cookie(visitor, "token"));
      assert.equal(me.statusCode, 200, "the visitor is still signed in");
      assert.equal(await app.prisma.refreshToken.count(), LEGACY_DEMO_ROWS, "no row added");
      for (const row of legacy) {
        assert.equal(await isRevoked(app, row.id), false, `old row ${row.id} untouched`);
      }
    });

    // The production setup: a demo is configured, a regular account keeps rotation and reuse detection
    test("with a demo configured, a regular account still rotates and detects a replay", async () => {
      await createDemoAccount();
      const regularEmail = "regular@example.com";
      await createAccount(app, regularEmail, "regular-password-1");
      const regularId = await userId(app, regularEmail);

      const live = await seedRefreshRow(app, regularId);
      const rotated = await refreshWith(app, live.cookie);
      assert.equal(rotated.statusCode, 200, "rotation works");
      assert.ok(cookie(rotated, REFRESH_COOKIE), "a new refresh cookie");
      assert.equal(await app.prisma.refreshToken.count(), 2, "the new row is stored");

      const replayed = await seedRefreshRow(app, regularId, GRACE_EXPIRED_MS);
      assert.equal((await refreshWith(app, replayed.cookie)).statusCode, 401, "replay refused");
      const liveLeft = await app.prisma.refreshToken.count({
        where: { userId: regularId, revokedAt: null },
      });
      assert.equal(liveLeft, 0, "a replay revokes every session of the regular account");
    });

    // ABE-R51: a replayed demo token used to revoke every session of the shared account
    test("an old demo refresh token gives no session and signs nobody else out", async () => {
      await createDemoAccount();
      const demoId = await userId(app, DEMO_EMAIL);
      const replayed = await seedRefreshRow(app, demoId, GRACE_EXPIRED_MS);
      const live = await seedRefreshRow(app, demoId);

      assert.equal((await refreshWith(app, replayed.cookie)).statusCode, 401, "replay refused");
      assert.equal(await isRevoked(app, live.id), false, "another visitor's row untouched");

      const exchanged = await refreshWith(app, live.cookie);
      assert.equal(exchanged.statusCode, 401, "a demo refresh token gives no session");
      assert.ok(clears(exchanged, "token", "/"), "access cookie cleared");
      assert.ok(clears(exchanged, REFRESH_COOKIE, REFRESH_COOKIE_PATH), "refresh cookie cleared");
      assert.equal(await isRevoked(app, live.id), true, "the presented row is revoked");
      assert.equal(await app.prisma.refreshToken.count(), 2, "no new row");
    });

    test("a demo session ends with its access token: there is nothing to refresh", async () => {
      await createDemoAccount();
      const demoId = await userId(app, DEMO_EMAIL);
      const accessCookie = (exp: number) =>
        app.signCookie(app.jwt.sign({ id: demoId, email: DEMO_EMAIL, tokenType: "access", exp }));
      const nowSeconds = Math.floor(Date.now() / MS_PER_SECOND);
      const valid = accessCookie(nowSeconds + DEMO_SESSION_SECONDS);
      assert.equal((await meWith(app, valid)).statusCode, 200, "the same token, not expired");
      const expired = accessCookie(nowSeconds - SECONDS_IN_PAST);
      assert.equal((await meWith(app, expired)).statusCode, 401, "expired access token");

      const visitor = await demoLogin(app);
      const refreshed = await app.inject({
        method: "POST",
        url: "/api/auth/refresh",
        cookies: { token: cookie(visitor, "token") },
      });
      assert.equal(refreshed.statusCode, 401, "no refresh cookie: 401");
      assert.ok(clears(refreshed, "token", "/"), "access cookie cleared");
      assert.ok(clears(refreshed, REFRESH_COOKIE, REFRESH_COOKIE_PATH), "refresh cookie cleared");
    });

    test("one demo visitor signing out does not sign out another", async () => {
      await createDemoAccount();
      const first = await demoLogin(app);
      const second = await demoLogin(app);
      const out = await app.inject({
        method: "POST",
        url: "/api/auth/logout",
        cookies: { token: cookie(first, "token") },
      });
      assert.equal(out.statusCode, 200, "logout");
      assert.ok(clears(out, "token", "/"), "access cookie cleared");
      assert.ok(clears(out, REFRESH_COOKIE, REFRESH_COOKIE_PATH), "refresh cookie cleared");
      assert.equal((await meWith(app, cookie(second, "token"))).statusCode, 200, "other visitor");
    });

    test("the demo button clears a regular account's refresh cookie in that browser", async () => {
      await createDemoAccount();
      const regularEmail = "regular@example.com";
      await createAccount(app, regularEmail, "regular-password-1");
      const regular = await seedRefreshRow(app, await userId(app, regularEmail));

      const res = await app.inject({
        method: "POST",
        url: "/api/auth/demo",
        payload: {},
        cookies: { [REFRESH_COOKIE]: regular.cookie },
      });
      assert.equal(res.statusCode, 200);
      assert.ok(clears(res, REFRESH_COOKIE, REFRESH_COOKIE_PATH), "refresh cookie cleared");
      assert.equal(await isRevoked(app, regular.id), false, "the regular row expires on its own");
    });
  });
});
