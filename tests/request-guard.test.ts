import { strict as assert } from "node:assert";
import { after, before, describe, test } from "node:test";
import rateLimit from "@fastify/rate-limit";
import sensible from "@fastify/sensible";
import Fastify, { type FastifyInstance } from "fastify";
import { loginPerEmailLimit } from "../src/plugins/rate-limit.plugin.js";
import { closeTestApp, createTestApp, createTestAppWithEnv, signInAs, stubQuery } from "./setup.js";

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

  test("a request has 60 s to arrive, and its headers no longer than that", () => {
    assert.equal(app.server.requestTimeout, 60_000);
    // Node swaps the two limits when the one for headers is the larger
    assert.ok(app.server.headersTimeout <= app.server.requestTimeout, "headers limit is larger");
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

  test("5000 made-up e-mails do not push a locked account out of the login counter", async () => {
    // 5000 is what the limiter keeps when no size is set. Only the limit runs: nothing is hashed
    const madeUpEmails = 5000;
    const small = Fastify();
    small.decorate("config", { ...app.config, AUTH_EMAIL_RATE_LIMIT_MAX: TEST_AUTH_LIMIT });
    await small.register(sensible);
    await small.register(rateLimit, { global: false });
    const limit = loginPerEmailLimit(small, (req) => String(req.headers["x-email"]));
    small.get("/login", { onRequest: limit }, async () => "ok");
    const attempt = async (email: string) =>
      (await small.inject({ url: "/login", headers: { "x-email": email } })).statusCode;
    try {
      for (let i = 0; i < TEST_AUTH_LIMIT; i++) assert.equal(await attempt("victim"), 200);
      assert.equal(await attempt("victim"), 429, "locked");
      for (let i = 0; i < madeUpEmails; i++) await attempt(`made-up-${i}`);
      assert.equal(await attempt("victim"), 429, "still locked");
    } finally {
      await small.close();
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

  test("the health routes are in the API docs", async () => {
    const spec = (await app.inject({ method: "GET", url: "/docs/json" })).json() as {
      paths: Record<string, unknown>;
    };
    for (const path of ["/health", "/api/health"]) assert.ok(path in spec.paths, path);
  });

  test("the API docs count against the global limit like any route", async () => {
    // Swagger is registered after the rate-limit plugin, so its routes get the default limit
    for (const url of ["/docs/json", "/docs/yaml"]) {
      const res = await app.inject({ method: "GET", url });
      assert.equal(res.statusCode, 200, url);
      assert.ok(res.headers["x-ratelimit-limit"], `${url} has no rate limit`);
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

/** Small, so a test reaches it in a few requests. */
const TEST_ANON_LIMIT = 4;

describe("anonymous limit (unknown paths and requests without a session)", () => {
  let limited: FastifyInstance;
  const from = (clientIp: string) => ({
    remoteAddress: RENDER_PROXY_IP,
    headers: { "x-forwarded-for": clientIp },
  });
  const get = (url: string, clientIp = CLIENT_IP, cookie?: string) =>
    limited.inject({
      method: "GET",
      url,
      remoteAddress: RENDER_PROXY_IP,
      headers: { "x-forwarded-for": clientIp, ...(cookie ? { cookie } : {}) },
    });

  // A fresh app per test: the bucket lives in the app's memory
  const boot = async () => {
    limited = await createTestAppWithEnv({ ANON_RATE_LIMIT_MAX: String(TEST_ANON_LIMIT) });
  };
  const shutdown = async () => {
    await closeTestApp(limited);
  };

  const assertLimited = (res: Awaited<ReturnType<typeof get>>, what: string) => {
    assert.equal(res.statusCode, 429, what);
    // The shape of every other 429 (route limits and the per-email limit go the same way)
    assert.deepEqual(
      res.json(),
      { error: "Too many requests, try again later", statusCode: 429 },
      `${what}: body`,
    );
    assert.ok(Number(res.headers["retry-after"]) > 0, `${what}: retry-after`);
    assert.equal(res.headers["x-ratelimit-limit"], String(TEST_ANON_LIMIT), `${what}: limit`);
    assert.equal(res.headers["x-ratelimit-remaining"], "0", `${what}: remaining`);
  };

  test("unknown paths: 404 up to the limit, then 429; another client keeps its own", async () => {
    await boot();
    try {
      for (let i = 0; i < TEST_ANON_LIMIT; i++) {
        const res = await get(`/api/auth/nope-${i}`);
        assert.equal(res.statusCode, 404, `request ${i + 1}`);
        assert.equal(
          res.headers["x-ratelimit-remaining"],
          String(TEST_ANON_LIMIT - i - 1),
          `request ${i + 1} shows what is left`,
        );
      }
      assertLimited(await get("/api/auth/nope-last"), "past the limit");
      assert.equal(
        (await get("/api/auth/nope-0", OTHER_CLIENT_IP)).statusCode,
        404,
        "other client",
      );
    } finally {
      await shutdown();
    }
  });

  test("protected routes without a session: 401 up to the limit, then 429", async () => {
    await boot();
    try {
      for (let i = 0; i < TEST_ANON_LIMIT; i++) {
        assert.equal((await get("/api/adserver/line-items")).statusCode, 401, `request ${i + 1}`);
      }
      assertLimited(await get("/api/adserver/line-items"), "past the limit");
    } finally {
      await shutdown();
    }
  });

  test("401 and 404 share one bucket", async () => {
    await boot();
    try {
      const half = TEST_ANON_LIMIT / 2;
      for (let i = 0; i < half; i++) {
        assert.equal((await get("/api/auth/me")).statusCode, 401, `401 #${i + 1}`);
        assert.equal((await get(`/nope-${i}`)).statusCode, 404, `404 #${i + 1}`);
      }
      assertLimited(await get("/api/auth/me"), "a 401 after the shared bucket is full");
      assertLimited(await get("/nope-last"), "a 404 after the shared bucket is full");
    } finally {
      await shutdown();
    }
  });

  test("a signed-in user is never charged, a bad token is", async () => {
    await boot();
    try {
      const cookie = await signInAs(limited, "anon-limit@example.com");
      for (let i = 0; i < TEST_ANON_LIMIT * 3; i++) {
        const res = await get("/api/auth/me", CLIENT_IP, cookie);
        assert.equal(res.statusCode, 200, `request ${i + 1}`);
      }
      // The good requests above left the bucket untouched
      for (let i = 0; i < TEST_ANON_LIMIT; i++) {
        const res = await get("/api/auth/me", CLIENT_IP, "token=not-a-token");
        assert.equal(res.statusCode, 401, `bad token ${i + 1}`);
      }
      assertLimited(await get("/api/auth/me", CLIENT_IP, "token=not-a-token"), "bad token");
      // The bucket is the client's, not the session's: a full bucket does not lock a user out
      assert.equal((await get("/api/auth/me", CLIENT_IP, cookie)).statusCode, 200, "user");
    } finally {
      await shutdown();
    }
  });

  test("unknown paths are counted before the body is read: a broken body cannot skip the bucket", async () => {
    await boot();
    try {
      const post = (payload: string) =>
        limited.inject({
          method: "POST",
          url: "/api/nope",
          payload,
          ...from(CLIENT_IP),
          headers: { ...from(CLIENT_IP).headers, "content-type": "application/json" },
        });
      for (let i = 0; i < TEST_ANON_LIMIT; i++) {
        assert.notEqual((await post(i % 2 ? "{" : "")).statusCode, 429, `request ${i + 1}`);
      }
      assertLimited(await post("{"), "broken JSON past the limit");
    } finally {
      await shutdown();
    }
  });

  test("HEAD counts like GET, a missing static file counts once", async () => {
    await boot();
    try {
      const head = (url: string) => limited.inject({ method: "HEAD", url, ...from(CLIENT_IP) });
      const missing = await get("/public/assets/missing.css");
      assert.equal(missing.statusCode, 404, "missing file");
      assert.equal(
        missing.headers["x-ratelimit-remaining"],
        String(TEST_ANON_LIMIT - 1),
        "charged once, not twice",
      );
      assert.equal((await head("/nope")).statusCode, 404, "HEAD unknown path");
      assert.equal(
        (await head("/api/adserver/line-items")).statusCode,
        401,
        "HEAD without a session",
      );
      assert.equal((await get("/nope")).statusCode, 404, "the last one left");
      assertLimited(await get("/nope"), "after a mix of GET, HEAD and a missing file");
      assertLimited(await get("/public/assets/missing.css"), "a missing file past the limit");
    } finally {
      await shutdown();
    }
  });

  test("preflight requests are not counted", async () => {
    await boot();
    try {
      for (let i = 0; i < TEST_ANON_LIMIT * 2; i++) {
        const res = await limited.inject({
          method: "OPTIONS",
          url: "/api/ads/lineitems",
          ...from(CLIENT_IP),
        });
        assert.notEqual(res.statusCode, 429, `preflight ${i + 1}`);
      }
      assert.equal((await get("/nope")).statusCode, 404, "the bucket is still empty");
    } finally {
      await shutdown();
    }
  });

  test("public routes and static files are not counted", async () => {
    await boot();
    try {
      for (let i = 0; i < TEST_ANON_LIMIT * 2; i++) {
        assert.equal((await get("/public/assets/tw-embed.css")).statusCode, 200, `file ${i + 1}`);
      }
      assert.equal((await get("/nope")).statusCode, 404, "the bucket is still empty");
    } finally {
      await shutdown();
    }
  });
});

describe("global auth limit (all clients together)", () => {
  const TEST_GLOBAL_AUTH_LIMIT = 3;

  test("login and register share one bucket across addresses; demo does not use it", async () => {
    const limited = await createTestAppWithEnv({
      AUTH_GLOBAL_RATE_LIMIT_MAX: String(TEST_GLOBAL_AUTH_LIMIT),
    });
    const post = (url: string, clientIp: string, payload?: object) =>
      limited.inject({
        method: "POST",
        url,
        remoteAddress: RENDER_PROXY_IP,
        headers: { "x-forwarded-for": clientIp },
        ...(payload ? { payload } : {}),
      });
    try {
      // Every attempt from a new address with a new email: only the global bucket is shared
      assert.equal(
        (
          await post("/api/auth/register", "198.51.100.1", {
            email: "g0@example.com",
            password: "password-123",
          })
        ).statusCode,
        201,
        "register",
      );
      for (let i = 1; i < TEST_GLOBAL_AUTH_LIMIT; i++) {
        const res = await post("/api/auth/login", `198.51.100.${i + 1}`, {
          email: `g${i}@example.com`,
          password: "wrong-password-1",
        });
        assert.equal(res.statusCode, 401, `login ${i}`);
      }
      const blocked = await post("/api/auth/login", "198.51.100.50", {
        email: "fresh@example.com",
        password: "wrong-password-1",
      });
      assert.equal(blocked.statusCode, 429, "login past the global limit");
      assert.ok(Number(blocked.headers["retry-after"]) > 0, "retry-after");
      const blockedRegister = await post("/api/auth/register", "198.51.100.51", {
        email: "fresh2@example.com",
        password: "password-123",
      });
      assert.equal(blockedRegister.statusCode, 429, "register past the global limit");
      // No demo account configured here: 404 means the route ran, the bucket did not stop it
      assert.equal((await post("/api/auth/demo", "198.51.100.52", {})).statusCode, 404, "demo");
    } finally {
      await closeTestApp(limited);
    }
  });

  test("a login refused by the per-email limit does not use the global bucket", async () => {
    const limited = await createTestAppWithEnv({
      AUTH_GLOBAL_RATE_LIMIT_MAX: String(TEST_GLOBAL_AUTH_LIMIT),
      AUTH_EMAIL_RATE_LIMIT_MAX: "1",
    });
    const login = (email: string, clientIp: string) =>
      limited.inject({
        method: "POST",
        url: "/api/auth/login",
        remoteAddress: RENDER_PROXY_IP,
        headers: { "x-forwarded-for": clientIp },
        payload: { email, password: "wrong-password-1" },
      });
    try {
      assert.equal((await login("victim@example.com", "198.51.100.1")).statusCode, 401, "first");
      assert.equal(
        (await login("victim@example.com", "198.51.100.2")).statusCode,
        429,
        "per email",
      );
      // Global bucket so far: 1 of 3. Two more fit only if the refused one was not counted
      for (let i = 0; i < TEST_GLOBAL_AUTH_LIMIT - 1; i++) {
        const res = await login(`other-${i}@example.com`, `198.51.100.${10 + i}`);
        assert.equal(res.statusCode, 401, `other ${i + 1}`);
      }
    } finally {
      await closeTestApp(limited);
    }
  });
});
