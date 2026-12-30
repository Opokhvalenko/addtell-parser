import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { REFRESH_COOKIE } from "../src/modules/auth/session.js";
import { closeTestApp, createAccount, createTestApp, createTestAppWithEnv } from "./setup.js";

const EMAIL = "Owner@Example.com";
const PASSWORD = "correct-horse-1";
const GRACE_EXPIRED_MS = 60_000;
const PARALLEL_REFRESHES = 5;
const REGULAR_ACCESS_SECONDS = 900;
const REGULAR_REFRESH_SECONDS = 604_800;

let app: FastifyInstance;

type Jar = Record<string, string>;
/** What `cookiesFrom` shows of an answer that clears both session cookies. */
const CLEARED: Jar = { token: "", [REFRESH_COOKIE]: "" };

function cookiesFrom(res: LightMyRequestResponse): Jar {
  return Object.fromEntries(res.cookies.map((c) => [c.name, c.value]));
}

function cookieHeader(jar: Jar): string {
  return Object.entries(jar)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

async function register(email = EMAIL): Promise<{ res: LightMyRequestResponse; jar: Jar }> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, password: PASSWORD },
  });
  return { res, jar: cookiesFrom(res) };
}

function refresh(jar: Jar) {
  return app.inject({
    method: "POST",
    url: "/api/auth/refresh",
    headers: { cookie: cookieHeader({ [REFRESH_COOKIE]: jar[REFRESH_COOKIE] ?? "" }) },
  });
}

function me(jar: Jar) {
  return app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie: cookieHeader(jar) } });
}

describe("auth session", () => {
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.refreshToken.deleteMany();
    await app.prisma.user.deleteMany();
  });

  test("register sets httpOnly Lax cookies and never returns a token in the body", async () => {
    const { res } = await register();
    assert.equal(res.statusCode, 201);
    const body = res.json();
    assert.deepEqual(Object.keys(body).sort(), ["email", "id"]);
    assert.equal(body.email, EMAIL.toLowerCase());

    const access = res.cookies.find((c) => c.name === "token");
    const refreshCookie = res.cookies.find((c) => c.name === REFRESH_COOKIE);
    assert.ok(access?.httpOnly && access.sameSite === "Lax" && access.path === "/");
    assert.ok(refreshCookie?.httpOnly && refreshCookie.sameSite === "Lax");
    assert.equal(refreshCookie.path, "/api/auth");

    // Regular lifetimes, pinned: 15 min access (cookie = JWT), 7 days refresh
    assert.equal(access.maxAge, REGULAR_ACCESS_SECONDS, "access cookie Max-Age");
    const jwt = app.unsignCookie(access.value).value ?? "";
    const payload = app.jwt.decode<{ exp: number; iat: number }>(jwt);
    assert.ok(payload, "access token decodes");
    assert.equal(payload.exp - payload.iat, REGULAR_ACCESS_SECONDS, "JWT lifetime");
    assert.equal(refreshCookie.maxAge, REGULAR_REFRESH_SECONDS, "refresh cookie Max-Age");
  });

  test("e-mail is case-insensitive for login and registration", async () => {
    await register();
    const duplicate = await register(EMAIL.toUpperCase());
    assert.equal(duplicate.res.statusCode, 409);

    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: `  ${EMAIL.toUpperCase()}`.trim(), password: PASSWORD },
    });
    assert.equal(login.statusCode, 200);
    assert.equal(login.json().token, undefined);
  });

  test("regex characters in an e-mail are matched literally, not as a pattern", async () => {
    assert.equal((await register("a.b+c@x.com")).res.statusCode, 201);
    for (const lookalike of ["aXb+c@x.com", "a.bbc@x.com", "a.b+c@x.co"]) {
      assert.equal((await register(lookalike)).res.statusCode, 201, lookalike);
    }
    assert.equal((await register("A.B+C@X.COM")).res.statusCode, 409);
  });

  test("unknown e-mail and wrong password give the same 401", async () => {
    await register();
    const unknown = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "nobody@example.com", password: PASSWORD },
    });
    const wrong = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: EMAIL, password: "wrong-password-1" },
    });
    assert.equal(unknown.statusCode, 401);
    assert.equal(wrong.statusCode, 401);
    assert.deepEqual(unknown.json(), wrong.json());
  });

  test("/me works with the access cookie and rejects requests without it", async () => {
    const { jar } = await register();
    const ok = await me(jar);
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(Object.keys(ok.json()).sort(), ["email", "id"]);
    assert.equal((await me({})).statusCode, 401);
  });

  test("access tokens without tokenType or without exp are rejected", async () => {
    const { res } = await register();
    const { id } = res.json();
    const noType = app.jwt.sign({ id, email: EMAIL }, { expiresIn: 60 });
    const noExp = app.jwt.sign({ id, email: EMAIL, tokenType: "access" });
    for (const token of [noType, noExp]) {
      const r = await app.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(r.statusCode, 401);
    }
  });

  test("the refresh token cannot be used as a Bearer access token", async () => {
    const { jar } = await register();
    const raw = app.unsignCookie(jar[REFRESH_COOKIE] ?? "").value ?? "";
    const r = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${raw}` },
    });
    assert.equal(r.statusCode, 401);
  });

  test("refresh rotates the token: the new one works, the old one does not", async () => {
    const { jar: first } = await register();
    const rotated = await refresh(first);
    assert.equal(rotated.statusCode, 200);
    const second = cookiesFrom(rotated);
    assert.notEqual(second[REFRESH_COOKIE], first[REFRESH_COOKIE]);
    assert.equal((await me(second)).statusCode, 200);

    // Within the grace period an old token just fails: the browser holds the new cookies
    const late = await refresh(first);
    assert.equal(late.statusCode, 409);
    assert.deepEqual(late.cookies, [], "the new cookies are not touched");
    assert.equal((await refresh(second)).statusCode, 200);
  });

  test("reusing an old refresh token after the grace period revokes every session", async () => {
    const { jar: first } = await register();
    const second = cookiesFrom(await refresh(first));
    await app.prisma.refreshToken.updateMany({
      where: { revokedAt: { not: null } },
      data: { revokedAt: new Date(Date.now() - GRACE_EXPIRED_MS) },
    });

    const replay = await refresh(first);
    assert.equal(replay.statusCode, 401);
    assert.deepEqual(cookiesFrom(replay), CLEARED);
    const killed = await refresh(second);
    assert.equal(killed.statusCode, 409, "the thief's replay must kill all sessions");
    assert.deepEqual(killed.cookies, [], "revoked a moment ago: looks like a lost race");
  });

  test("a reused token is a lost race for 30 s, then a stolen one", async () => {
    const { jar } = await register();
    await refresh(jar);
    for (const [seconds, status] of [
      [25, 409],
      [35, 401],
    ] as const) {
      await app.prisma.refreshToken.updateMany({
        where: { revokedAt: { not: null } },
        data: { revokedAt: new Date(Date.now() - seconds * 1000) },
      });
      assert.equal((await refresh(jar)).statusCode, status, `${seconds} s after the refresh`);
    }
  });

  test("parallel refreshes with the same token: exactly one succeeds", async () => {
    const { jar } = await register();
    const results = await Promise.all(
      Array.from({ length: PARALLEL_REFRESHES }, () => refresh(jar)),
    );
    const winners = results.filter((r) => r.statusCode === 200);
    assert.equal(winners.length, 1);
    for (const lost of results.filter((r) => r.statusCode !== 200)) {
      assert.equal(lost.statusCode, 409);
      assert.deepEqual(lost.cookies, [], "a lost race sets and clears nothing");
    }
    const winner = winners[0];
    assert.ok(winner, "one refresh won");
    assert.equal((await me(cookiesFrom(winner))).statusCode, 200);
    assert.equal((await refresh(cookiesFrom(winner))).statusCode, 200);
  });

  test("a refresh without a cookie, with an unknown or an expired token clears the cookies", async () => {
    const { jar } = await register();
    await app.prisma.refreshToken.updateMany({ data: { expiresAt: new Date(Date.now() - 1) } });
    const unknown = { [REFRESH_COOKIE]: app.signCookie("made-up-token") };
    for (const [label, sent] of Object.entries({ none: {}, unknown, expired: jar })) {
      const res = await refresh(sent);
      assert.equal(res.statusCode, 401, label);
      assert.deepEqual(cookiesFrom(res), CLEARED, label);
    }
  });

  test("logout revokes the refresh token", async () => {
    const { jar } = await register();
    const out = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(out.statusCode, 200);
    const late = await refresh(jar);
    assert.equal(late.statusCode, 409);
    assert.deepEqual(late.cookies, [], "no session comes back");
  });

  // A form with enctype="text/plain" on another site reaches both routes. Its cookies stay behind
  // (SameSite=Lax), so the answer used to clear the session cookies of the visitor
  const fromSite = (path: string, site: string, jar: Jar = {}) =>
    app.inject({
      method: "POST",
      url: `/api/auth/${path}`,
      headers: {
        cookie: cookieHeader(jar),
        "content-type": "text/plain",
        "sec-fetch-site": site,
      },
      payload: "a=1",
    });

  for (const path of ["logout", "refresh"]) {
    test(`${path} from another site is a 403 that leaves the session alone`, async () => {
      const { jar } = await register();
      for (const [label, sent] of Object.entries({ "no cookies": {}, "the session": jar })) {
        const res = await fromSite(path, "cross-site", sent);
        assert.equal(res.statusCode, 403, label);
        assert.equal(res.headers["set-cookie"], undefined, `${label}: no cookie is touched`);
        assert.deepEqual(Object.keys(res.json()).sort(), ["error", "statusCode"], label);
      }
      assert.equal((await refresh(jar)).statusCode, 200, "the refresh token still works");
    });
  }

  test("logout and refresh work from the own site and from the address bar", async () => {
    for (const site of ["same-origin", "same-site", "none"]) {
      const { jar } = await register(`${site}@example.com`);
      const renewed = await fromSite("refresh", site, jar);
      assert.equal(renewed.statusCode, 200, `refresh, ${site}`);
      const out = await fromSite("logout", site, cookiesFrom(renewed));
      assert.equal(out.statusCode, 200, `logout, ${site}`);
      assert.deepEqual(cookiesFrom(out), CLEARED, `logout, ${site}`);
    }
  });

  test("CORS allows only the exact configured origins", async () => {
    const preflight = (origin: string) =>
      app.inject({
        method: "OPTIONS",
        url: "/api/auth/me",
        headers: { origin, "access-control-request-method": "GET" },
      });
    const evil = await preflight("https://evil-attacker.vercel.app");
    assert.equal(evil.headers["access-control-allow-origin"], undefined);
    const own = await preflight("http://localhost:5173");
    assert.equal(own.headers["access-control-allow-origin"], "http://localhost:5173");
  });
});

for (const [url, setting] of [
  ["/api/auth/refresh", "AUTH_RATE_LIMIT_MAX"],
  ["/api/auth/logout", "RATE_LIMIT_MAX"],
] as const) {
  test(`refused requests from another site count against the limit of ${url}`, async () => {
    const limit = 2;
    const limitedApp = await createTestAppWithEnv({ [setting]: String(limit) });
    try {
      const statuses: number[] = [];
      for (let i = 0; i <= limit; i++) {
        const res = await limitedApp.inject({
          method: "POST",
          url,
          headers: { "sec-fetch-site": "cross-site" },
        });
        statuses.push(res.statusCode);
      }
      assert.deepEqual(statuses, [403, 403, 429]);
    } finally {
      await closeTestApp(limitedApp);
    }
  });
}

/**
 * ABE-R32: an email finds only the account stored under exactly that (normalized) email.
 * On MongoDB a case-insensitive Prisma filter is a regex built from the typed text, so
 * `v.ctim@x.com` used to reach `victim@x.com` and `a{99999}@x.com` made the query throw.
 */
describe("e-mail lookup is exact, never a pattern", () => {
  const VICTIM = "victim@x.com";
  const VICTIM_PASSWORD = "victim-password-7";
  // Each one matches VICTIM when read as a regex; the format allows all of these characters
  const LOOKALIKES = [
    "v.ctim@x.com",
    "vic*tim@x.com",
    "nomatch|victim@x.com",
    "^victim@x.com",
    "victim$@x.com",
  ];
  /** Low enough to exhaust in a test; the suite default is 10. */
  const EMAIL_LIMIT = 3;

  let lookupApp: FastifyInstance;

  const login = (email: string, password: string) =>
    lookupApp.inject({ method: "POST", url: "/api/auth/login", payload: { email, password } });
  const registerAs = (email: string) =>
    lookupApp.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email, password: PASSWORD },
    });

  before(async () => {
    lookupApp = await createTestAppWithEnv({ AUTH_EMAIL_RATE_LIMIT_MAX: String(EMAIL_LIMIT) });
  });
  after(async () => {
    await closeTestApp(lookupApp);
  });
  beforeEach(async () => {
    await lookupApp.prisma.refreshToken.deleteMany();
    await lookupApp.prisma.user.deleteMany();
    await createAccount(lookupApp, VICTIM, VICTIM_PASSWORD);
  });

  test("a look-alike email with the victim's password does not sign in", async () => {
    for (const lookalike of LOOKALIKES) {
      const res = await login(lookalike, VICTIM_PASSWORD);
      assert.ok([400, 401].includes(res.statusCode), `${lookalike} → ${res.statusCode}`);
    }
    // The format accepts these two, so a 400 would hide a lookup that still matched
    for (const valid of ["v.ctim@x.com", "vic*tim@x.com"]) {
      assert.equal((await login(valid, VICTIM_PASSWORD)).statusCode, 401, valid);
    }
  });

  test("a look-alike email is free to register, not «taken»", async () => {
    for (const lookalike of LOOKALIKES) {
      const res = await registerAs(lookalike);
      assert.ok([201, 400].includes(res.statusCode), `${lookalike} → ${res.statusCode}`);
    }
    // The dotted one is a valid address, so it must be a new account, not the victim's
    assert.equal(await lookupApp.prisma.user.count({ where: { email: "v.ctim@x.com" } }), 1);
  });

  test("a regex the database cannot run gives 401/201, never 500", async () => {
    const tooLarge = "a{99999}@x.com";
    assert.equal((await login(tooLarge, PASSWORD)).statusCode, 401);
    assert.equal((await registerAs(tooLarge)).statusCode, 201);

    const backtracking = `${"z*".repeat(20)}y@x.com`;
    const res = await login(backtracking, PASSWORD);
    assert.equal(res.statusCode, 401);
  });

  // Its own account: the per-email counter lives in the app's memory and is not reset between
  // tests, so spending the victim's would make later tests depend on their order
  test("once the per-email limit is spent, a look-alike with the right password gets nothing", async () => {
    const limited = "limited@x.com";
    await createAccount(lookupApp, limited, VICTIM_PASSWORD);
    for (let i = 0; i < EMAIL_LIMIT; i++) {
      assert.equal((await login(limited, "wrong-password-1")).statusCode, 401);
    }
    assert.equal((await login(limited, VICTIM_PASSWORD)).statusCode, 429);

    const bypass = await login("l.mited@x.com", VICTIM_PASSWORD);
    assert.equal(bypass.statusCode, 401);
    assert.equal(
      bypass.cookies.find((c) => c.name === "token"),
      undefined,
    );
  });

  test("upper case still signs in; a space-padded email is refused by the schema", async () => {
    const email = "casey@x.com";
    await createAccount(lookupApp, email, VICTIM_PASSWORD);
    assert.equal((await login(email.toUpperCase(), VICTIM_PASSWORD)).statusCode, 200);
    assert.equal((await login(`  ${email} `, VICTIM_PASSWORD)).statusCode, 400);
  });

  // Pins the intended behaviour: a mixed-case row from before normalization needs
  // `npm run migrate:lowercase-emails`; bringing back a case-insensitive lookup is not the fix
  test("a stored mixed-case email is no longer found; its lowercase form can register", async () => {
    await createAccount(lookupApp, "Legacy@X.com", VICTIM_PASSWORD);
    assert.equal((await login("legacy@x.com", VICTIM_PASSWORD)).statusCode, 401);
    assert.equal((await registerAs("legacy@x.com")).statusCode, 201);
  });
});
