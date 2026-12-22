import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import fastifyCookie from "@fastify/cookie";
import Fastify, { type FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { clearSessionCookies } from "../src/modules/auth/session.js";
import uidCookiePlugin from "../src/plugins/cookie.plugin.js";
import { type SecureCookieConfig, secureCookies } from "../src/utils/cookie-options.js";

const TEST_COOKIE_SECRET = "cookie-options-test-secret-at-least-32-chars";

describe("secureCookies (BE14-14)", () => {
  const cases: Array<[SecureCookieConfig, boolean]> = [
    [{ NODE_ENV: "production" }, true],
    [{ NODE_ENV: "production", COOKIE_SECURE: "true" }, true],
    // Production can never turn Secure off
    [{ NODE_ENV: "production", COOKIE_SECURE: "false" }, true],
    [{ NODE_ENV: "development" }, false],
    [{ NODE_ENV: "development", COOKIE_SECURE: "true" }, true],
    [{ NODE_ENV: "development", COOKIE_SECURE: "false" }, false],
    [{ NODE_ENV: "test" }, false],
    [{}, false],
  ];
  for (const [config, expected] of cases) {
    test(`${JSON.stringify(config)} → ${expected}`, () => {
      assert.equal(secureCookies(config), expected);
    });
  }
});

/**
 * The uid plugin on a bare Fastify: `buildApp` cannot run in production here, because the
 * test-database guard refuses `NODE_ENV=production`.
 */
async function uidApp(config: SecureCookieConfig & { APP_ORIGIN?: string }) {
  const app = Fastify({ logger: false });
  // The only cast here: the uid plugin reads just these keys
  app.decorate("config", config as FastifyInstance["config"]);
  await app.register(fastifyCookie, { secret: TEST_COOKIE_SECRET });
  // The uid plugin declares a dependency on the jwt plugin; it uses nothing from it
  await app.register(fp(async () => {}, { name: "jwt" }));
  await app.register(uidCookiePlugin);
  app.get("/api/bid", async (req) => ({ uid: req.uid }));
  return app;
}

async function uidSetCookie(config: SecureCookieConfig & { APP_ORIGIN?: string }) {
  const app = await uidApp(config);
  try {
    const res = await app.inject({ method: "GET", url: "/api/bid" });
    assert.equal(res.statusCode, 200);
    const header = res.headers["set-cookie"];
    assert.equal(typeof header, "string", "exactly one Set-Cookie");
    return String(header);
  } finally {
    await app.close();
  }
}

describe("uid cookie Secure (BE14-14)", () => {
  test("production with COOKIE_SECURE=false still sets Secure (SameSite=None needs it)", async () => {
    const cookie = await uidSetCookie({
      NODE_ENV: "production",
      COOKIE_SECURE: "false",
      APP_ORIGIN: "https://adtell.example",
    });
    assert.match(cookie, /^uid=/);
    assert.match(cookie, /;\s*Secure(;|$)/i);
    assert.match(cookie, /;\s*SameSite=None(;|$)/i);
  });

  test("development without COOKIE_SECURE has no Secure (localhost over http)", async () => {
    const cookie = await uidSetCookie({
      NODE_ENV: "development",
      APP_ORIGIN: "http://localhost:5173",
    });
    assert.match(cookie, /^uid=/);
    assert.doesNotMatch(cookie, /Secure/i);
    assert.match(cookie, /;\s*SameSite=Lax(;|$)/i);
  });

  test("a valid signed uid is kept: no new cookie, the same id", async () => {
    const app = await uidApp({ NODE_ENV: "production", APP_ORIGIN: "https://adtell.example" });
    try {
      const first = await app.inject({ method: "GET", url: "/api/bid" });
      const signed = first.cookies.find((c) => c.name === "uid")?.value;
      assert.ok(signed);
      const again = await app.inject({ method: "GET", url: "/api/bid", cookies: { uid: signed } });
      assert.equal(again.headers["set-cookie"], undefined);
      assert.equal(again.json<{ uid: string }>().uid, first.json<{ uid: string }>().uid);
    } finally {
      await app.close();
    }
  });

  test("development with COOKIE_SECURE=true sets Secure, like the session cookies", async () => {
    const cookie = await uidSetCookie({
      NODE_ENV: "development",
      COOKIE_SECURE: "true",
      APP_ORIGIN: "http://localhost:5173",
    });
    assert.match(cookie, /;\s*Secure(;|$)/i);
  });
});

describe("session cookies Secure (BE14-14)", () => {
  test("production with COOKIE_SECURE=false keeps them Secure (unchanged rule)", async () => {
    const app = Fastify({ logger: false });
    // The only cast here: the session helpers read just these keys
    app.decorate("config", {
      NODE_ENV: "production",
      COOKIE_SECURE: "false",
    } as FastifyInstance["config"]);
    await app.register(fastifyCookie, { secret: TEST_COOKIE_SECRET });
    app.post("/logout", async (_req, reply) => {
      clearSessionCookies(app, reply);
      return { ok: true };
    });
    try {
      const res = await app.inject({ method: "POST", url: "/logout" });
      assert.ok(res.cookies.length >= 2, "access and refresh cookies are cleared");
      for (const cookie of res.cookies) assert.equal(cookie.secure, true, cookie.name);
    } finally {
      await app.close();
    }
  });
});
