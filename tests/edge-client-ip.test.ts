import { strict as assert } from "node:assert";
import { after, before, describe, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { makeLogger } from "../src/app.js";
import { closeTestApp, createTestApp, createTestAppWithEnv, HOUR_MS, signInAs } from "./setup.js";

/** Render's internal hop: the last X-Forwarded-For entry and `req.ip`. */
const RENDER_PROXY_IP = "10.204.1.17";
/** A proxy inside the Render container reaches the app over loopback. */
const LOCAL_PEER = "127.0.0.1";
/** The Cloudflare address Render receives requests from. */
const CLOUDFLARE_EGRESS = "104.16.0.1";
const VISITOR_IP_HEADER = "x-adtell-visitor-ip";
const CF_CLIENT_HEADER = "cf-connecting-ip";
const TEST_AUTH_LIMIT = 3;

/** The site's Vercel project sends this with every request it proxies (`EDGE_PROXY_SECRET`). */
const EDGE_SECRET = "ab".repeat(32);
const PREVIOUS_EDGE_SECRET = "cd".repeat(32);
const EDGE_SECRET_HEADER = "x-adtell-edge-secret";
/** Routable visitor addresses: documentation ranges count as internal and are never trusted. */
const VISITOR_A = "93.184.216.40";
const VISITOR_B = "93.184.216.41";
/** The address Vercel puts in X-Forwarded-For before its own: never used for the key. */
const CHAIN_VISITOR = "93.184.216.39";
/** Last octet where a series of made-up visitor addresses starts (93.184.216.100, .101, …). */
const FORGED_HOST_BASE = 100;
const GENERAL_LIMIT = 60;
const BID_LIMIT = 120;
const EDGE_AD_CREATE_LIMIT = 2;

type EdgeHeaders = { visitor: string; egress: string; secret?: string };

/** The fields of a JSON log line the request log test reads. */
type LogLine = {
  msg?: string;
  headers?: Record<string, string>;
  request?: { headers: Record<string, string> };
  req?: { clientIp?: string; remoteAddress?: string; url?: string; forwardedShape?: string };
};

/** Each scenario uses its own egress address, so its counters start fresh. */
let egressCounter = 0;
const nextEgress = () => `76.76.21.${++egressCounter}`;

/**
 * A request as Render hands it on (live log, 11.12): `<who connected to Cloudflare>, <Cloudflare
 * egress>, <Render internal>` in X-Forwarded-For, the first of them in `cf-connecting-ip`.
 */
function throughRender(
  client: string,
  extra: Record<string, string> = {},
): { remoteAddress: string; headers: Record<string, string> } {
  return {
    remoteAddress: LOCAL_PEER,
    headers: {
      "x-forwarded-for": `${client}, ${CLOUDFLARE_EGRESS}, ${RENDER_PROXY_IP}`,
      [CF_CLIENT_HEADER]: client,
      ...extra,
    },
  };
}

/** Through the site: Vercel connects to Cloudflare; its middleware adds visitor and secret. */
function throughSite({ visitor, egress, secret }: EdgeHeaders): {
  remoteAddress: string;
  headers: Record<string, string>;
} {
  const site = throughRender(egress, {
    [VISITOR_IP_HEADER]: visitor,
    ...(secret === undefined ? {} : { [EDGE_SECRET_HEADER]: secret }),
  });
  // Vercel's visitor entry in front of its own address, as in the live log; never the key
  site.headers["x-forwarded-for"] = `${CHAIN_VISITOR}, ${site.headers["x-forwarded-for"]}`;
  return site;
}

/**
 * `x-ratelimit-remaining` of the general limit after one request. A public route: on a
 * protected one the session check answers 401 before any route limit runs.
 */
async function generalRemaining(target: FastifyInstance, edge: EdgeHeaders): Promise<number> {
  const res = await target.inject({
    method: "POST",
    url: "/api/auth/logout",
    ...throughSite(edge),
  });
  assert.equal(res.statusCode, 200);
  return Number(res.headers["x-ratelimit-remaining"]);
}

describe("client address behind the site's proxy (Vercel → Render)", () => {
  let edgeApp: FastifyInstance;
  before(async () => {
    edgeApp = await createTestAppWithEnv({
      EDGE_PROXY_SECRET: EDGE_SECRET,
      EDGE_PROXY_SECRET_PREVIOUS: PREVIOUS_EDGE_SECRET,
      AUTH_RATE_LIMIT_MAX: String(TEST_AUTH_LIMIT),
      REGISTER_PER_IP_DAILY_MAX: "1",
      AD_CREATE_RATE_LIMIT_MAX: String(EDGE_AD_CREATE_LIMIT),
    });
  });
  after(async () => {
    await closeTestApp(edgeApp);
  });

  test("visitors behind one Vercel address get separate login limits", async () => {
    const egress = nextEgress();
    const login = (visitor: string) =>
      edgeApp.inject({
        method: "POST",
        url: "/api/auth/login",
        ...throughSite({ visitor, egress, secret: EDGE_SECRET }),
        payload: { email: "nobody@example.com", password: "wrong-password-1" },
      });
    for (let i = 0; i < TEST_AUTH_LIMIT; i++) await login(VISITOR_A);
    const blocked = await login(VISITOR_A);
    assert.equal(blocked.statusCode, 429, "visitor A is over the limit");
    assert.ok(blocked.headers["retry-after"]);
    assert.equal((await login(VISITOR_B)).statusCode, 401, "visitor B keeps its own quota");
  });

  test("the general limit counts each visitor; the previous secret still works", async () => {
    const egress = nextEgress();
    assert.equal(
      await generalRemaining(edgeApp, { visitor: VISITOR_A, egress, secret: EDGE_SECRET }),
      GENERAL_LIMIT - 1,
    );
    assert.equal(
      await generalRemaining(edgeApp, { visitor: VISITOR_A, egress, secret: EDGE_SECRET }),
      GENERAL_LIMIT - 2,
    );
    assert.equal(
      await generalRemaining(edgeApp, { visitor: VISITOR_B, egress, secret: EDGE_SECRET }),
      GENERAL_LIMIT - 1,
    );
    assert.equal(
      await generalRemaining(edgeApp, {
        visitor: "93.184.216.42",
        egress,
        secret: PREVIOUS_EDGE_SECRET,
      }),
      GENERAL_LIMIT - 1,
    );
  });

  test("without the right secret every visitor counts against the Vercel address", async () => {
    const egress = nextEgress();
    const wrongSecrets = [
      undefined,
      "a".repeat(64),
      "",
      `${EDGE_SECRET}0`,
      EDGE_SECRET.slice(1),
      EDGE_SECRET.toUpperCase(),
      "x".repeat(1000),
    ];
    for (const [i, secret] of wrongSecrets.entries()) {
      const visitor = `93.184.216.${FORGED_HOST_BASE + i}`;
      const edge = secret === undefined ? { visitor, egress } : { visitor, egress, secret };
      assert.equal(
        await generalRemaining(edgeApp, edge),
        GENERAL_LIMIT - 1 - i,
        String(secret).slice(0, 20),
      );
    }
  });

  test("a direct caller is keyed on its own address, whatever it forwards", async () => {
    const direct = "93.184.216.60";
    const call = (forged: Record<string, string>) => {
      const render = throughRender(direct);
      return edgeApp.inject({
        method: "POST",
        url: "/api/auth/logout",
        remoteAddress: render.remoteAddress,
        headers: {
          ...render.headers,
          ...forged,
          // Entries a client sends itself end up to the left of the one Cloudflare appends
          "x-forwarded-for": `${forged["x-forwarded-for"] ?? VISITOR_A}, ${render.headers["x-forwarded-for"]}`,
        },
      });
    };
    const first = await call({
      [EDGE_SECRET_HEADER]: "a".repeat(64),
      [VISITOR_IP_HEADER]: VISITOR_A,
    });
    const second = await call({ [VISITOR_IP_HEADER]: VISITOR_B });
    const third = await call({ "x-forwarded-for": `${VISITOR_B}, 192.0.2.1, 100.64.0.1` });
    assert.equal(Number(first.headers["x-ratelimit-remaining"]), GENERAL_LIMIT - 1);
    assert.equal(Number(second.headers["x-ratelimit-remaining"]), GENERAL_LIMIT - 2);
    assert.equal(Number(third.headers["x-ratelimit-remaining"]), GENERAL_LIMIT - 3);
    const other = await edgeApp.inject({
      method: "POST",
      url: "/api/auth/logout",
      ...throughRender("93.184.216.61"),
    });
    assert.equal(Number(other.headers["x-ratelimit-remaining"]), GENERAL_LIMIT - 1, "own bucket");

    // Failed logins with a new forged visitor and a fake secret each time: still one quota
    const login = (i: number) =>
      edgeApp.inject({
        method: "POST",
        url: "/api/auth/login",
        ...throughRender(direct, {
          [VISITOR_IP_HEADER]: `93.184.216.${FORGED_HOST_BASE + i}`,
          [EDGE_SECRET_HEADER]: `${i}`.repeat(64).slice(0, 64),
        }),
        // Its own account: the 429 below must come from the address limit, not the per-account one
        payload: { email: "direct-caller@example.com", password: "wrong-password-1" },
      });
    for (let i = 0; i < TEST_AUTH_LIMIT; i++) await login(i);
    const blocked = await login(TEST_AUTH_LIMIT);
    assert.equal(blocked.statusCode, 429);
    assert.ok(blocked.headers["retry-after"]);
    // The account limit would answer "Too many login attempts"
    assert.match(blocked.json().error, /^Rate limit exceeded/, "the address limit answered");
  });

  test("a direct IPv6 caller is keyed on its /64", async () => {
    const remaining = async (client: string) => {
      const res = await edgeApp.inject({
        method: "POST",
        url: "/api/auth/logout",
        ...throughRender(client),
      });
      return Number(res.headers["x-ratelimit-remaining"]);
    };
    assert.equal(await remaining("2a00:1450:4001:90a::1"), GENERAL_LIMIT - 1);
    assert.equal(await remaining("2a00:1450:4001:90a::2"), GENERAL_LIMIT - 2, "same /64");
  });

  test("a bad visitor header with the right secret counts against the Vercel address, no error", async () => {
    const egress = nextEgress();
    const badVisitors = [
      "",
      "unknown",
      "999.1.1.1",
      `${VISITOR_A}:443`,
      "кирилиця",
      "10.0.0.1",
      "127.0.0.1",
      "::1",
    ];
    for (const [i, visitor] of badVisitors.entries()) {
      assert.equal(
        await generalRemaining(edgeApp, { visitor, egress, secret: EDGE_SECRET }),
        GENERAL_LIMIT - 1 - i,
        JSON.stringify(visitor),
      );
    }
  });

  test("IPv6 visitors are counted per /64", async () => {
    const egress = nextEgress();
    const remaining = (visitor: string) =>
      generalRemaining(edgeApp, { visitor, egress, secret: EDGE_SECRET });
    assert.equal(await remaining("2a00:1450:4001:80b::1"), GENERAL_LIMIT - 1);
    assert.equal(await remaining("2a00:1450:4001:80b::2"), GENERAL_LIMIT - 2, "same /64");
    assert.equal(await remaining("2a00:1450:4001:80c::1"), GENERAL_LIMIT - 1, "another /64");
  });

  test("route limits (bid, ad creation) count each visitor too", async () => {
    const egress = nextEgress();
    // Ad creation needs a session: without one the session check answers before the limit
    const cookie = await signInAs(edgeApp, "edge-owner@example.com");
    const remaining = async (method: "GET" | "POST", url: string, visitor: string) => {
      const site = throughSite({ visitor, egress, secret: EDGE_SECRET });
      const res = await edgeApp.inject({
        method,
        url,
        remoteAddress: site.remoteAddress,
        headers: { ...site.headers, cookie },
      });
      return Number(res.headers["x-ratelimit-remaining"]);
    };
    const bid = "/api/bid?size=300x250&type=banner";
    assert.equal(await remaining("GET", bid, VISITOR_A), BID_LIMIT - 1);
    assert.equal(await remaining("GET", bid, VISITOR_A), BID_LIMIT - 2);
    assert.equal(await remaining("GET", bid, VISITOR_B), BID_LIMIT - 1);
    // No body: the limit counts before validation answers 400
    const create = "/api/adserver/line-items";
    assert.equal(await remaining("POST", create, VISITOR_A), EDGE_AD_CREATE_LIMIT - 1);
    assert.equal(await remaining("POST", create, VISITOR_A), EDGE_AD_CREATE_LIMIT - 2);
    assert.equal(await remaining("POST", create, VISITOR_B), EDGE_AD_CREATE_LIMIT - 1);
  });

  test("the daily registration cap is per visitor", async () => {
    const egress = nextEgress();
    const register = (visitor: string, email: string) =>
      edgeApp.inject({
        method: "POST",
        url: "/api/auth/register",
        ...throughSite({ visitor, egress, secret: EDGE_SECRET }),
        payload: { email, password: "password-123" },
      });
    assert.equal((await register(VISITOR_A, "edge-a1@example.com")).statusCode, 201);
    const second = await register(VISITOR_A, "edge-a2@example.com");
    assert.equal(second.statusCode, 429, "visitor A reached the cap");
    assert.ok(second.headers["retry-after"]);
    assert.equal(
      (await register(VISITOR_B, "edge-b1@example.com")).statusCode,
      201,
      "visitor B did not",
    );
  });

  test("requests of the expected shapes and requests without Cloudflare log no warning", async (t) => {
    const warn = t.mock.method(edgeApp.log, "warn");
    // Later than any warning the tests above caused
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 2 * HOUR_MS });
    const logout = (request: { remoteAddress: string; headers: Record<string, string> }) =>
      edgeApp.inject({ method: "POST", url: "/api/auth/logout", ...request });
    await logout({ remoteAddress: LOCAL_PEER, headers: {} }); // a health check
    await logout(throughRender("93.184.216.62"));
    await logout(throughSite({ visitor: VISITOR_A, egress: nextEgress(), secret: EDGE_SECRET }));
    assert.equal(warn.mock.callCount(), 0);
  });

  test("a rejected header is logged at most once an hour per reason, with a count", async (t) => {
    const warn = t.mock.method(edgeApp.log, "warn");
    // Later than any warning the tests above caused
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 2 * HOUR_MS });
    const egress = nextEgress();
    const warnings = () => warn.mock.calls.map((call) => call.arguments[0]);
    const forged = { visitor: VISITOR_A, egress, secret: "a".repeat(64) };
    const heldBackForged = 3;

    for (let i = 0; i <= heldBackForged; i++) await generalRemaining(edgeApp, forged);
    assert.equal(warnings().length, 1, "one warning for a flood");
    await generalRemaining(edgeApp, { visitor: "10.0.0.1", egress, secret: EDGE_SECRET });
    assert.equal(warnings().length, 2, "each reason has its own");
    // Cloudflare's header with a chain of another shape (a changed proxy setup)
    await edgeApp.inject({
      method: "POST",
      url: "/api/auth/logout",
      remoteAddress: LOCAL_PEER,
      headers: {
        "x-forwarded-for": `${VISITOR_A}, ${RENDER_PROXY_IP}`,
        [CF_CLIENT_HEADER]: VISITOR_A,
      },
    });
    assert.equal(warnings().length, 3);

    t.mock.timers.tick(HOUR_MS);
    await generalRemaining(edgeApp, forged);
    const reasonOf = (fields: unknown) =>
      typeof fields === "object" && fields !== null && "reason" in fields
        ? fields.reason
        : undefined;
    // A drift rejects every request from the site: the count shows it even when a forged
    // header took the first warning (the first two also count what the tests above held back;
    // keep this test last in its describe)
    assert.deepEqual(warnings().map(reasonOf), [
      "edge-secret",
      "visitor-header",
      "direct-shape",
      "edge-secret",
    ]);
    assert.deepEqual(warnings()[3], {
      reason: "edge-secret",
      rejectedSinceLastWarning: heldBackForged,
    });
  });
});

describe("client address when the edge secret is not usable", () => {
  test("no secret configured: the header is ignored", async () => {
    const plain = await createTestApp();
    try {
      const egress = nextEgress();
      assert.equal(
        await generalRemaining(plain, { visitor: VISITOR_A, egress, secret: EDGE_SECRET }),
        GENERAL_LIMIT - 1,
      );
      assert.equal(
        await generalRemaining(plain, { visitor: VISITOR_B, egress, secret: EDGE_SECRET }),
        GENERAL_LIMIT - 2,
      );
    } finally {
      await closeTestApp(plain);
    }
  });

  test("no trusted proxy hop: direct callers share the peer's bucket, site visitors do not", async () => {
    const noHops = await createTestAppWithEnv({
      EDGE_PROXY_SECRET: EDGE_SECRET,
      // Also proves an emptied previous secret (left after a rotation) does not stop the start
      EDGE_PROXY_SECRET_PREVIOUS: "",
      TRUST_PROXY_HOPS: "0",
    });
    try {
      // The chain no longer ends at `req.ip` (the loopback peer): Cloudflare's entry is not used
      const direct = (client: string) =>
        noHops.inject({ method: "POST", url: "/api/auth/logout", ...throughRender(client) });
      assert.equal(
        Number((await direct(VISITOR_A)).headers["x-ratelimit-remaining"]),
        GENERAL_LIMIT - 1,
      );
      assert.equal(
        Number((await direct(VISITOR_B)).headers["x-ratelimit-remaining"]),
        GENERAL_LIMIT - 2,
      );
      // The visitor header does not depend on the chain
      const egress = nextEgress();
      assert.equal(
        await generalRemaining(noHops, { visitor: VISITOR_A, egress, secret: EDGE_SECRET }),
        GENERAL_LIMIT - 1,
      );
      assert.equal(
        await generalRemaining(noHops, { visitor: VISITOR_B, egress, secret: EDGE_SECRET }),
        GENERAL_LIMIT - 1,
      );
    } finally {
      await closeTestApp(noHops);
    }
  });

  test("a set but malformed secret stops the start, names the variable, not the value", async () => {
    const almost = EDGE_SECRET.slice(1);
    for (const [env, value] of [
      [{ EDGE_PROXY_SECRET: "" }, undefined],
      [{ EDGE_PROXY_SECRET: almost }, almost],
      [{ EDGE_PROXY_SECRET: EDGE_SECRET.toUpperCase() }, EDGE_SECRET.toUpperCase()],
      [{ EDGE_PROXY_SECRET: `${EDGE_SECRET}\n` }, EDGE_SECRET],
      [{ EDGE_PROXY_SECRET: EDGE_SECRET, EDGE_PROXY_SECRET_PREVIOUS: almost }, almost],
      [{ EDGE_PROXY_SECRET: EDGE_SECRET, EDGE_PROXY_SECRET_PREVIOUS: " " }, undefined],
    ] as const) {
      await assert.rejects(
        createTestAppWithEnv(env),
        (error: unknown) => {
          // The deploy log shows this message: it must not hand out (most of) the secret
          const message = error instanceof Error ? error.message : String(error);
          assert.match(message, /EDGE_PROXY_SECRET/);
          if (value !== undefined) assert.ok(!message.includes(value), message);
          return true;
        },
        JSON.stringify(env).slice(0, 60),
      );
    }
  });
});

describe("request log", () => {
  const BEARER_SECRET = "bearer-secret-in-a-log-test";
  const COOKIE_SECRET = "cookie-secret-in-a-log-test";
  /** Visitor addresses as proxies may spell them: IPv4, IPv6, hex-mapped, zone id, private. */
  const FORWARDED_SPELLINGS = [
    "93.184.216.42",
    "2001:4860:4860::8888",
    "::ffff:5db8:d82b",
    "fe80::1%eth0",
    "10.204.1.99",
  ];

  test("names the address rate limits count and never prints the edge secret", async () => {
    const lines: string[] = [];
    // The app's logger options on a real request, with request logging on as in production
    const logged = Fastify({
      logger: {
        ...makeLogger(false),
        level: "info",
        stream: { write: (line: string) => void lines.push(line) },
      },
    });
    logged.decorateRequest("clientIp", { getter: () => VISITOR_A });
    // Headers logged on purpose, at the top level and nested: the request serializer never
    // prints headers, so a plain request log would pass trivially
    logged.get("/logs-headers", async (req) => {
      req.log.info({ headers: req.headers }, "top");
      req.log.info({ request: { headers: req.headers } }, "nested");
      return { ok: true };
    });
    try {
      const egress = "76.76.21.200";
      const res = await logged.inject({
        method: "GET",
        url: "/logs-headers?token=s3cr3t&email=a%40b.c",
        remoteAddress: egress,
        headers: {
          [EDGE_SECRET_HEADER]: EDGE_SECRET,
          authorization: `Bearer ${BEARER_SECRET}`,
          cookie: `token=${COOKIE_SECRET}`,
          accept: "*/*",
          // The last entry equals the peer (`req.ip`), which marks it with `*`
          "x-forwarded-for": [...FORWARDED_SPELLINGS, egress].join(", "),
        },
      });
      assert.equal(res.statusCode, 200);

      assert.ok(lines.length > 0);
      assert.ok(
        lines.every((line) => !line.includes(EDGE_SECRET)),
        "the secret is never printed",
      );
      for (const secret of [BEARER_SECRET, COOKIE_SECRET]) {
        assert.ok(
          lines.every((line) => !line.includes(secret)),
          "a token is never printed",
        );
      }
      const entries = lines.map((line): LogLine => JSON.parse(line));
      const byMessage = (msg: string) => entries.find((entry) => entry.msg === msg);
      assert.equal(byMessage("top")?.headers?.[EDGE_SECRET_HEADER], "[Redacted]");
      assert.equal(byMessage("top")?.headers?.accept, "*/*", "other headers stay");
      assert.equal(byMessage("nested")?.request?.headers[EDGE_SECRET_HEADER], "[Redacted]");
      for (const name of ["authorization", "cookie"]) {
        assert.equal(byMessage("top")?.headers?.[name], "[Redacted]", name);
        assert.equal(byMessage("nested")?.request?.headers[name], "[Redacted]", name);
      }
      const incoming = byMessage("incoming request")?.req;
      assert.equal(incoming?.clientIp, "93.184.216.0");
      assert.equal(incoming?.remoteAddress, "76.76.21.0");
      assert.equal(incoming?.url, "/logs-headers", "the query string is never logged");
      assert.equal(
        incoming?.forwardedShape,
        "xff=pub,pub,pub,ll,p10,pub* peer=pub=ip edge=1 cfray=0 vid=0 proto=-",
      );
      // The "top" and "nested" lines print the headers on purpose; the request line never does.
      // Without the fields that hold addresses on purpose (and `host`, `localhost:80`), no value
      // in it looks like an address, in any spelling
      const requestLine = lines.find((line) => line.includes('"incoming request"')) ?? "";
      const parsed: Record<string, unknown> & { req?: Record<string, unknown> } =
        JSON.parse(requestLine);
      const { req: fields = {}, hostname: _hostname, ...rest } = parsed;
      const { clientIp: _clientIp, remoteAddress: _remote, host: _host, ...other } = fields;
      const values = [...Object.values(rest), ...Object.values(other)].map(String);
      assert.ok(values.includes(incoming?.forwardedShape ?? "missing"));
      for (const value of values) {
        assert.doesNotMatch(value, /\d{1,3}(?:\.\d{1,3}){3}|:/, value);
      }
      for (const spelling of [
        ...FORWARDED_SPELLINGS,
        "93.184.216.43",
        "fe80::1",
        VISITOR_A,
        egress,
      ]) {
        assert.ok(!requestLine.includes(spelling), `${spelling} is not in the request line`);
      }
    } finally {
      await logged.close();
    }
  });
});
