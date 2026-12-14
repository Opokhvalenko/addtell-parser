import { strict as assert } from "node:assert";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { closeTestApp, createTestApp, createTestAppWithEnv, stubQuery } from "./setup.js";

/** A request that hangs is the bug this guards against; anything slower than this is a failure. */
const FAST_RESPONSE_MS = 1000;
/**
 * The address a trusted private peer forwards last: `req.ip` with one trusted hop. These tests
 * cover that fallback (no Cloudflare headers); Render's real chain is in `edge-client-ip.test.ts`.
 */
const CLIENT_IP = "203.0.113.7";
const OTHER_CLIENT_IP = "203.0.113.8";
/** Render's load balancer reaches the app from its private network. */
const RENDER_PROXY_IP = "10.204.1.17";
/** A routable address: documentation ranges count as internal, like the proxy network. */
const DIRECT_CLIENT_IP = "93.184.216.34";
const TEST_AUTH_LIMIT = 3;

let app: FastifyInstance;

async function timed(url: string, method: "GET" | "POST" = "GET") {
  const startedAt = Date.now();
  const res = await Promise.race([
    app.inject({ method, url }),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), FAST_RESPONSE_MS)),
  ]);
  return { res, ms: Date.now() - startedAt };
}

describe("request guard", () => {
  before(async () => {
    // With an operator configured, every bid reads the database (the operator's account)
    app = await createTestAppWithEnv({ PUBLIC_AD_OWNER_EMAILS: "operator@example.com" });
  });
  after(async () => {
    await closeTestApp(app);
  });

  test("unknown paths answer 404 at once instead of hanging", async () => {
    for (const url of ["/nope.js", "/api/nope", "/ads/missing.json"]) {
      const { res } = await timed(url);
      assert.ok(res, `${url} hung`);
      assert.equal(res.statusCode, 404, url);
    }
  });

  test("protected routes answer 401 without a session", async () => {
    for (const [method, url] of [
      ["POST", "/api/ads/lineitems"],
      ["POST", "/api/adserver/line-items"],
      ["GET", "/api/auth/me"],
    ] as const) {
      const { res } = await timed(url, method);
      assert.ok(res, `${url} hung`);
      assert.equal(res.statusCode, 401, url);
    }
  });

  test("public static files are served without a session", async () => {
    const res = await app.inject({ method: "GET", url: "/public/assets/tw-embed.css" });
    assert.equal(res.statusCode, 200);
    // The old copy of the same folder at the root is gone: one mount, one path
    assert.equal(
      (await app.inject({ method: "GET", url: "/assets/tw-embed.css" })).statusCode,
      404,
    );
  });

  test("a prefix of a public route does not make a lookalike path public", async () => {
    // Previously `startsWith("/feed")` also opened e.g. /feedback
    const { res } = await timed("/feedback", "POST");
    assert.ok(res);
    assert.notEqual(res.statusCode, 200);
  });

  test("login is limited per peer address, forged leading X-Forwarded-For entries do not reset it", async () => {
    // A separate app with a small limit (the shared one allows many test registrations)
    const previous = process.env.AUTH_RATE_LIMIT_MAX;
    process.env.AUTH_RATE_LIMIT_MAX = String(TEST_AUTH_LIMIT);
    const limited = await createTestApp();
    process.env.AUTH_RATE_LIMIT_MAX = previous;
    const attempts = TEST_AUTH_LIMIT + 1;
    let last = 0;
    for (let i = 0; i < attempts; i++) {
      const res = await limited.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: { "x-forwarded-for": `10.0.0.${i}, ${CLIENT_IP}` },
        payload: { email: "nobody@example.com", password: "wrong-password-1" },
      });
      last = res.statusCode;
      if (i === attempts - 1) {
        assert.equal(res.json().statusCode, 429);
        assert.ok(res.headers["retry-after"]);
      }
    }
    await closeTestApp(limited);
    assert.equal(last, 429);
  });

  test("clients behind the proxy get separate limits; a direct client cannot pick its IP", async () => {
    const previous = process.env.AUTH_RATE_LIMIT_MAX;
    process.env.AUTH_RATE_LIMIT_MAX = String(TEST_AUTH_LIMIT);
    const limited = await createTestApp();
    process.env.AUTH_RATE_LIMIT_MAX = previous;
    const login = (remoteAddress: string, forwardedFor: string) =>
      limited.inject({
        method: "POST",
        url: "/api/auth/login",
        remoteAddress,
        headers: { "x-forwarded-for": forwardedFor },
        payload: { email: "nobody@example.com", password: "wrong-password-1" },
      });
    try {
      // Behind a trusted private peer, without Cloudflare's headers: `req.ip` is the last entry
      for (let i = 0; i <= TEST_AUTH_LIMIT; i++) await login(RENDER_PROXY_IP, CLIENT_IP);
      assert.equal(
        (await login(RENDER_PROXY_IP, CLIENT_IP)).statusCode,
        429,
        "client behind proxy",
      );
      assert.notEqual(
        (await login(RENDER_PROXY_IP, OTHER_CLIENT_IP)).statusCode,
        429,
        "another client behind proxy",
      );

      // A public peer is not a trusted proxy: its forwarded header is ignored
      for (let i = 0; i <= TEST_AUTH_LIMIT; i++) {
        await login(DIRECT_CLIENT_IP, `198.51.100.${i}`);
      }
      assert.equal(
        (await login(DIRECT_CLIENT_IP, "198.51.100.200")).statusCode,
        429,
        "direct client",
      );
    } finally {
      await closeTestApp(limited);
    }
  });

  test("login is limited per account: new client addresses do not add attempts", async () => {
    // Through the site, every Vercel egress address has its own per-IP quota
    const env = { AUTH_RATE_LIMIT_MAX: "1000", AUTH_EMAIL_RATE_LIMIT_MAX: String(TEST_AUTH_LIMIT) };
    const previous = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    const limited = await createTestApp();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const login = (email: string, clientIp: string) =>
      limited.inject({
        method: "POST",
        url: "/api/auth/login",
        remoteAddress: RENDER_PROXY_IP,
        headers: { "x-forwarded-for": clientIp },
        payload: { email, password: "wrong-password-1" },
      });
    try {
      for (let i = 0; i < TEST_AUTH_LIMIT; i++) {
        assert.equal((await login("victim@example.com", `198.51.100.${i}`)).statusCode, 401);
      }
      // Another address and another spelling of the same account: still the same quota
      const blocked = await login("Victim@Example.com", "198.51.100.99");
      assert.equal(blocked.statusCode, 429, "the account is limited, not the address");
      assert.ok(blocked.headers["retry-after"]);
      assert.equal(
        (await login("other@example.com", "198.51.100.0")).statusCode,
        401,
        "other accounts keep their own quota",
      );
      // No second mount of the auth routes with its own quota
      const unprefixed = await limited.inject({
        method: "POST",
        url: "/auth/login",
        remoteAddress: RENDER_PROXY_IP,
        headers: { "x-forwarded-for": "198.51.100.97" },
        payload: { email: "victim@example.com", password: "wrong-password-1" },
      });
      assert.equal(unprefixed.statusCode, 404, "auth routes live only under /api/auth");
      // Look-alike spellings (KELVIN SIGN, dotted İ) are not emails here: no separate quota
      for (const lookAlike of ["victim@exampl\u212A.com", "v\u0130ctim@example.com"]) {
        assert.equal((await login(lookAlike, "198.51.100.98")).statusCode, 400, lookAlike);
      }
    } finally {
      await closeTestApp(limited);
    }
  });

  test("server errors do not leak internal messages from any plugin's routes", async () => {
    // The real app, not a bare instance: a plugin registered before the error handler keeps
    // Fastify's default one, which sends `message` and `code` to the client
    const secret = "getaddrinfo ENOTFOUND db.internal.example";
    const fail = () => Promise.reject(new Error(secret));
    // Collected inside try: if the second stub throws, the first one is still undone
    const restore: Array<() => void> = [];
    try {
      // Login looks the email up with findUnique (ABE-R32)
      restore.push(stubQuery(app.prisma.user, "findUnique", fail));
      restore.push(stubQuery(app.prisma.user, "findMany", fail));
      for (const [method, url, payload] of [
        ["POST", "/api/auth/login", { email: "a@example.com", password: "password-123" }],
        ["GET", "/api/bid?size=300x250&type=banner", undefined],
      ] as const) {
        const res = await app.inject({ method, url, ...(payload ? { payload } : {}) });
        assert.equal(res.statusCode, 500, url);
        assert.deepEqual(res.json(), { error: "Internal Server Error", statusCode: 500 }, url);
      }
    } finally {
      for (const undo of restore) undo();
    }
  });

  test("something thrown that is not an error object is still a generic 500", async () => {
    const restore = stubQuery(app.prisma.user, "findMany", () => Promise.reject("raw string"));
    try {
      const res = await app.inject({ method: "GET", url: "/api/bid?size=300x250&type=banner" });
      assert.equal(res.statusCode, 500);
      assert.deepEqual(res.json(), { error: "Internal Server Error", statusCode: 500 });
    } finally {
      restore();
    }
  });

  test("/health is ok with the default MongoDB analytics store (ClickHouse is not a dependency)", async () => {
    const res = await app.inject({ method: "GET", url: "/health" });
    assert.equal(res.statusCode, 200);
    assert.equal((res.json() as { status: string }).status, "ok");
  });

  test("/health reports only up/down, never error texts", async () => {
    const res = await app.inject({ method: "GET", url: "/health" });
    const { checks } = res.json() as { checks: Record<string, Record<string, unknown>> };
    for (const check of Object.values(checks)) {
      assert.deepEqual(Object.keys(check), ["ok"]);
    }
  });

  test("anonymous ad requests get a signed uid cookie for frequency capping", async () => {
    const res = await app.inject({ method: "GET", url: "/api/bid?size=300x250" });
    assert.ok(res.cookies.some((c) => c.name === "uid" && c.httpOnly));
  });

  test("the uid cookie is not set on other responses (e.g. long-cached static files)", async () => {
    for (const url of ["/assets/tw-embed.css", "/health"]) {
      const res = await app.inject({ method: "GET", url });
      assert.ok(!res.cookies.some((c) => c.name === "uid"), url);
    }
  });
});
