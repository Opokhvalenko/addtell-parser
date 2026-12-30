import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import {
  CF_CLIENT_HEADER,
  canonicalIp,
  EDGE_SECRET_HEADER,
  edgeSecretDigests,
  networkOf,
  rateLimitKey,
  resolveClientIp,
  VISITOR_IP_HEADER,
} from "../src/utils/client-ip.js";

const SECRET = "ab".repeat(32);
const PREVIOUS_SECRET = "cd".repeat(32);
const OTHER_SECRET = "a".repeat(64);
/** Routable visitor addresses: documentation ranges count as internal and are never trusted. */
const VISITOR_IP = "93.184.216.34";
const OTHER_VISITOR_IP = "93.184.216.35";
/** What Vercel put in front of its own address; never the key. */
const CHAIN_VISITOR_IP = "93.184.216.36";
/** The address Vercel reaches the API from, shared by many visitors of the site. */
const VERCEL_EGRESS_IP = "76.76.21.21";
/** The Cloudflare address Render receives a request from (public). */
const CLOUDFLARE_EGRESS_IP = "104.16.0.1";
/** Render's internal hop: the last X-Forwarded-For entry and `req.ip` (private). */
const RENDER_INTERNAL_IP = "10.204.1.17";

const digests = edgeSecretDigests([SECRET, PREVIOUS_SECRET]);

type Headers = Record<string, string | string[]>;

/**
 * A request as Render hands it on, from the live log (11.12): X-Forwarded-For ends with
 * `<who connected to Cloudflare>, <Cloudflare egress>, <Render internal>`, and Cloudflare sets
 * `cf-connecting-ip` to the first of the three.
 */
function directRequest(client: string, extra: Headers = {}) {
  return {
    ip: RENDER_INTERNAL_IP,
    headers: {
      "x-forwarded-for": `${client}, ${CLOUDFLARE_EGRESS_IP}, ${RENDER_INTERNAL_IP}`,
      [CF_CLIENT_HEADER]: client,
      ...extra,
    } as Headers,
  };
}

/**
 * Through the site: `<visitor>, <Vercel egress>, <Cloudflare egress>, <Render internal>`, as in
 * the live log; the middleware adds the secret and the visitor header. The chain's visitor entry
 * is a different address, so a test passes only when the key comes from the header.
 */
function siteRequest(visitor: string | string[], secret: string | string[] = SECRET) {
  const req = directRequest(VERCEL_EGRESS_IP, {
    [EDGE_SECRET_HEADER]: secret,
    [VISITOR_IP_HEADER]: visitor,
  });
  req.headers["x-forwarded-for"] = `${CHAIN_VISITOR_IP}, ${req.headers["x-forwarded-for"]}`;
  return req;
}

describe("canonicalIp", () => {
  test("keeps IPv4 as it is", () => {
    assert.equal(canonicalIp("93.184.216.34"), "93.184.216.34");
  });

  test("one spelling per IPv6 address: case, zero compression and leading zeros", () => {
    const expected = "2001:db8:0:0:0:0:0:1";
    for (const spelling of [
      "2001:db8::1",
      "2001:DB8::1",
      "2001:0db8:0000:0000:0000:0000:0000:0001",
    ]) {
      assert.equal(canonicalIp(spelling), expected, spelling);
    }
    assert.equal(canonicalIp("::"), "0:0:0:0:0:0:0:0");
    assert.equal(canonicalIp("1:2:3:4:5:6:7::"), "1:2:3:4:5:6:7:0");
  });

  test("IPv4-mapped IPv6, dotted or hex, is the IPv4 address", () => {
    for (const mapped of ["::ffff:93.184.216.34", "::FFFF:5db8:d822", "0:0:0:0:0:ffff:5db8:d822"]) {
      assert.equal(canonicalIp(mapped), "93.184.216.34", mapped);
    }
  });

  test("drops an IPv6 zone id", () => {
    assert.equal(canonicalIp("fe80::1%eth0"), "fe80:0:0:0:0:0:0:1");
  });

  test("a dotted IPv4 tail that is not IPv4-mapped stays IPv6", () => {
    assert.equal(canonicalIp("64:ff9b::93.184.216.34"), "64:ff9b:0:0:0:0:5db8:d822");
    assert.equal(canonicalIp("::93.184.216.34"), "0:0:0:0:0:0:5db8:d822");
  });

  test("anything that is not an address is rejected", () => {
    for (const value of [
      "",
      " ",
      "unknown",
      "999.1.1.1",
      "93.184.216.34:443",
      "[2001:db8::1]",
      "01.2.3.4",
      "93.184.216.34 ",
      "кирилиця",
      "🙂",
      "1:2:3:4:5:6:7:8:9",
    ]) {
      assert.equal(canonicalIp(value), undefined, JSON.stringify(value));
    }
  });
});

describe("rateLimitKey", () => {
  test("an IPv4 address is its own key, an IPv4-mapped one too", () => {
    assert.equal(rateLimitKey("93.184.216.34"), "93.184.216.34");
    assert.equal(rateLimitKey("::ffff:93.184.216.34"), "93.184.216.34");
  });

  test("IPv6 is keyed by its /64: one home or mobile line owns a whole /64", () => {
    const key = rateLimitKey("2a00:1450:4001:80b::200e");
    assert.equal(key, "2a00:1450:4001:80b::/64");
    assert.equal(rateLimitKey("2A00:1450:4001:080B:ffff:1:2:3"), key, "same /64");
    assert.notEqual(rateLimitKey("2a00:1450:4001:80c::200e"), key, "next /64");
  });
});

describe("edgeSecretDigests", () => {
  test("only configured secrets count", () => {
    assert.equal(edgeSecretDigests([undefined, undefined]).length, 0);
    assert.equal(edgeSecretDigests([SECRET, undefined]).length, 1);
    // An emptied `_PREVIOUS` left in the host's settings means "no previous secret"
    assert.equal(edgeSecretDigests([SECRET, ""]).length, 1);
  });
});

describe("resolveClientIp: direct callers", () => {
  test("the client is the entry Cloudflare appended, the one cf-connecting-ip names", () => {
    assert.deepEqual(resolveClientIp(directRequest(VISITOR_IP), digests), { ip: VISITOR_IP });
    assert.deepEqual(resolveClientIp(directRequest(OTHER_VISITOR_IP), digests), {
      ip: OTHER_VISITOR_IP,
    });
  });

  test("entries a client sent itself stay to the left and do not matter, however many", () => {
    for (const forged of [
      "8.8.8.8",
      "192.0.2.1, 100.64.0.1, 8.8.8.8",
      Array.from({ length: 2000 }, () => "8.8.8.8").join(", "),
      ",".repeat(16_000),
    ]) {
      const req = directRequest(VISITOR_IP);
      req.headers["x-forwarded-for"] = `${forged}, ${req.headers["x-forwarded-for"]}`;
      assert.deepEqual(resolveClientIp(req, digests), { ip: VISITOR_IP }, forged.slice(0, 40));
    }
  });

  test("addresses are compared and returned in canonical form", () => {
    const mapped = directRequest(VISITOR_IP, { [CF_CLIENT_HEADER]: `::ffff:${VISITOR_IP}` });
    assert.deepEqual(resolveClientIp(mapped, digests), { ip: VISITOR_IP });
    const hexEntries = {
      ip: `::ffff:${RENDER_INTERNAL_IP}`,
      headers: {
        "x-forwarded-for": `::ffff:5db8:d822, ${CLOUDFLARE_EGRESS_IP}, ::ffff:acc:111`,
        [CF_CLIENT_HEADER]: VISITOR_IP,
      },
    };
    assert.deepEqual(resolveClientIp(hexEntries, digests), { ip: VISITOR_IP });
    const v6 = directRequest("2A00:1450:4001:80B::200E", {
      [CF_CLIENT_HEADER]: "2a00:1450:4001:80b::200e%eth0",
    });
    assert.deepEqual(resolveClientIp(v6, digests), { ip: "2a00:1450:4001:80b:0:0:0:200e" });
  });

  test("no cf-connecting-ip (local, health checks): the peer, nothing to report", () => {
    const req = directRequest(VISITOR_IP);
    delete req.headers[CF_CLIENT_HEADER];
    assert.deepEqual(resolveClientIp(req, digests), { ip: RENDER_INTERNAL_IP });
    assert.deepEqual(resolveClientIp({ ip: "127.0.0.1", headers: {} }, digests), {
      ip: "127.0.0.1",
    });
  });

  test("a chain of any other shape falls back to the peer and is reported", () => {
    const chain = (
      forwardedFor: string | string[] | undefined,
      cf: string | string[] = VISITOR_IP,
    ) => {
      const headers: Headers = { [CF_CLIENT_HEADER]: cf };
      if (forwardedFor !== undefined) headers["x-forwarded-for"] = forwardedFor;
      return { ip: RENDER_INTERNAL_IP, headers };
    };
    const tail = `${CLOUDFLARE_EGRESS_IP}, ${RENDER_INTERNAL_IP}`;
    for (const req of [
      chain(undefined),
      chain(""),
      chain(tail), // two entries
      chain(`${VISITOR_IP}, ${tail}`, OTHER_VISITOR_IP), // cf-connecting-ip is not that entry
      chain(`${VISITOR_IP}, ${tail}`, CLOUDFLARE_EGRESS_IP),
      chain(`${VISITOR_IP}, ${CLOUDFLARE_EGRESS_IP}, 10.1.1.1, ${RENDER_INTERNAL_IP}`), // two private
      chain(`${VISITOR_IP}, 10.1.1.1, ${RENDER_INTERNAL_IP}`), // the hop before Render is private
      chain(`${VISITOR_IP}, ${tail}, 10.1.1.1`), // does not end at the peer
      chain(`${VISITOR_IP}, ${CLOUDFLARE_EGRESS_IP}`), // ends at a public address
      chain(`${VISITOR_IP}, ${tail},`), // a trailing comma: the last entry is empty
      chain(`${VISITOR_IP},, ${RENDER_INTERNAL_IP}`), // an empty Cloudflare entry
      chain(`10.0.0.1, ${tail}`, "10.0.0.1"), // a private client
      chain(`203.0.113.7, ${tail}`, "203.0.113.7"), // documentation range
      chain(`${VISITOR_IP}:443, ${tail}`, `${VISITOR_IP}:443`),
      chain(`unknown, ${tail}`, "unknown"),
      chain(`${VISITOR_IP}, ${tail}`, `${VISITOR_IP}, ${VISITOR_IP}`),
      chain(`${VISITOR_IP}, ${tail}`, [VISITOR_IP, VISITOR_IP]),
      chain([`${VISITOR_IP}, ${tail}`]),
    ]) {
      assert.deepEqual(
        resolveClientIp(req, digests),
        { ip: RENDER_INTERNAL_IP, rejected: "direct-shape" },
        JSON.stringify(req.headers).slice(0, 120),
      );
    }
  });

  test("a hop count that makes the Cloudflare egress the peer falls back, never to a client value", () => {
    const req = directRequest(VISITOR_IP);
    assert.deepEqual(resolveClientIp({ ...req, ip: CLOUDFLARE_EGRESS_IP }, digests), {
      ip: CLOUDFLARE_EGRESS_IP,
      rejected: "direct-shape",
    });
  });

  test("a caller with no proxy in front cannot end the chain at its own address", () => {
    // Connects straight from a public address and writes the whole chain and Cloudflare's header
    const caller = "8.8.4.4";
    const req = {
      ip: caller,
      headers: {
        "x-forwarded-for": `${VISITOR_IP}, ${CLOUDFLARE_EGRESS_IP}, ${caller}`,
        [CF_CLIENT_HEADER]: VISITOR_IP,
      },
    };
    assert.deepEqual(resolveClientIp(req, digests), { ip: caller, rejected: "direct-shape" });
  });

  test("a visitor header sent straight to the API without the secret is ignored", () => {
    const req = directRequest(VISITOR_IP, { [VISITOR_IP_HEADER]: OTHER_VISITOR_IP });
    assert.deepEqual(resolveClientIp(req, digests), { ip: VISITOR_IP });
  });
});

describe("resolveClientIp: requests through the site", () => {
  test("with a matching secret the key is the visitor the site's middleware names", () => {
    assert.deepEqual(resolveClientIp(siteRequest(VISITOR_IP), digests), { ip: VISITOR_IP });
    // Rotation: the previous secret is still accepted while Vercel redeploys
    assert.deepEqual(resolveClientIp(siteRequest(VISITOR_IP, PREVIOUS_SECRET), digests), {
      ip: VISITOR_IP,
    });
  });

  test("two visitors behind one Vercel address get two keys", () => {
    const keys = [VISITOR_IP, OTHER_VISITOR_IP].map(
      (visitor) => resolveClientIp(siteRequest(visitor), digests).ip,
    );
    assert.deepEqual(keys, [VISITOR_IP, OTHER_VISITOR_IP]);
  });

  test("X-Forwarded-For is not read for the visitor: a forged chain changes nothing", () => {
    // Seen live: Vercel sometimes passes the client's own entries on instead of the visitor
    const req = siteRequest(VISITOR_IP);
    req.headers["x-forwarded-for"] =
      `192.0.2.1, 100.64.0.1, ${VERCEL_EGRESS_IP}, ${CLOUDFLARE_EGRESS_IP}, ${RENDER_INTERNAL_IP}`;
    assert.deepEqual(resolveClientIp(req, digests), { ip: VISITOR_IP });
    req.headers["x-forwarded-for"] =
      `${OTHER_VISITOR_IP}, ${CLOUDFLARE_EGRESS_IP}, ${RENDER_INTERNAL_IP}`;
    assert.deepEqual(resolveClientIp(req, digests), { ip: VISITOR_IP });
  });

  test("the visitor comes out in canonical form; IPv6 is keyed by its /64", () => {
    assert.deepEqual(resolveClientIp(siteRequest(`::ffff:${VISITOR_IP}`), digests), {
      ip: VISITOR_IP,
    });
    const { ip } = resolveClientIp(siteRequest("2A00:1450:4001:80B::200E"), digests);
    assert.equal(ip, "2a00:1450:4001:80b:0:0:0:200e");
    assert.equal(rateLimitKey(ip), "2a00:1450:4001:80b::/64");
  });

  test("a wrong secret counts against the Vercel address and is reported", () => {
    for (const secret of [
      OTHER_SECRET,
      "",
      `${SECRET}0`,
      SECRET.slice(1),
      SECRET.toUpperCase(),
      `${SECRET}\n`,
      `${SECRET}, ${SECRET}`,
      [SECRET, SECRET],
      "x".repeat(1000),
    ]) {
      assert.deepEqual(
        resolveClientIp(siteRequest(VISITOR_IP, secret), digests),
        { ip: VERCEL_EGRESS_IP, rejected: "edge-secret" },
        JSON.stringify(secret).slice(0, 40),
      );
    }
  });

  test("no secret configured: the Vercel address, reported (Render lost its secret)", () => {
    assert.deepEqual(resolveClientIp(siteRequest(VISITOR_IP), edgeSecretDigests([undefined, ""])), {
      ip: VERCEL_EGRESS_IP,
      rejected: "edge-secret-unconfigured",
    });
  });

  test("a missing or unusable visitor header counts against the Vercel address, reported", () => {
    const missing = siteRequest(VISITOR_IP);
    delete missing.headers[VISITOR_IP_HEADER];
    const requests = [
      missing,
      ...[
        "",
        " ",
        "unknown",
        "999.1.1.1",
        `${VISITOR_IP}:443`,
        `[${"2001:4860:4860::8888"}]`,
        `${VISITOR_IP}, ${OTHER_VISITOR_IP}`,
        [VISITOR_IP],
        "кирилиця",
        "🙂",
        "10.0.0.1",
        "100.64.0.1",
        "127.0.0.1",
        "::1",
        "::ffff:127.0.0.1",
        "fe80::1%eth0",
        "203.0.113.7", // documentation range
        "1".repeat(16_000),
      ].map((visitor) => siteRequest(visitor)),
    ];
    for (const req of requests) {
      assert.deepEqual(
        resolveClientIp(req, digests),
        { ip: VERCEL_EGRESS_IP, rejected: "visitor-header" },
        JSON.stringify(req.headers[VISITOR_IP_HEADER] ?? "missing").slice(0, 40),
      );
    }
  });

  test("a rejected secret with an odd chain falls back to the peer, the secret is the reason", () => {
    const req = siteRequest(VISITOR_IP, OTHER_SECRET);
    req.headers["x-forwarded-for"] = VISITOR_IP;
    assert.deepEqual(resolveClientIp(req, digests), {
      ip: RENDER_INTERNAL_IP,
      rejected: "edge-secret",
    });
  });
});

describe("networkOf: an address for the log", () => {
  const CASES: Array<[string, string | undefined, string]> = [
    ["IPv4 is its /24", "93.184.216.34", "93.184.216.0"],
    ["an IPv4 that is a network already", "93.184.216.0", "93.184.216.0"],
    ["IPv6 is its /48", "2606:4700:12:3456:789a:bcde:f012:3456", "2606:4700:12::"],
    ["a shortened IPv6", "2606:4700::1", "2606:4700:0::"],
    ["IPv4 inside IPv6, dotted", "::ffff:93.184.216.34", "93.184.216.0"],
    ["IPv4 inside IPv6, hex", "::ffff:5db8:d822", "93.184.216.0"],
    ["a zone id is dropped", "fe80::1%eth0", "fe80:0:0::"],
    ["not an address", "93.184.216.34:443", "unknown"],
    ["empty", "", "unknown"],
    ["no address: the socket is closed", undefined, "unknown"],
  ];
  for (const [name, raw, expected] of CASES) {
    test(name, () => assert.equal(networkOf(raw), expected));
  }
});
