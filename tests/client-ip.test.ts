import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import {
  canonicalIp,
  EDGE_SECRET_HEADER,
  edgeSecretDigests,
  MAX_FORWARDED_ENTRIES,
  rateLimitKey,
  resolveClientIp,
} from "../src/utils/client-ip.js";

const SECRET = "ab".repeat(32);
const PREVIOUS_SECRET = "cd".repeat(32);
const OTHER_SECRET = "a".repeat(64);
/** Routable visitor addresses: documentation ranges count as internal and are never trusted. */
const VISITOR_IP = "93.184.216.34";
/** The address Render appends: the Vercel egress the request came from (= `req.ip`). */
const EGRESS_IP = "76.76.21.21";

const digests = edgeSecretDigests([SECRET, PREVIOUS_SECRET]);

function request(forwardedFor: string | undefined, secret: string | string[] | undefined) {
  const headers: Record<string, string | string[]> = {};
  if (forwardedFor !== undefined) headers["x-forwarded-for"] = forwardedFor;
  if (secret !== undefined) headers[EDGE_SECRET_HEADER] = secret;
  return { ip: EGRESS_IP, headers };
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

describe("resolveClientIp", () => {
  test("with a matching secret, the visitor is the entry before the one Render appended", () => {
    assert.deepEqual(resolveClientIp(request(`${VISITOR_IP}, ${EGRESS_IP}`, SECRET), digests), {
      ip: VISITOR_IP,
    });
    // Rotation: the previous secret is still accepted while Vercel redeploys
    assert.deepEqual(
      resolveClientIp(request(`${VISITOR_IP}, ${EGRESS_IP}`, PREVIOUS_SECRET), digests),
      { ip: VISITOR_IP },
    );
  });

  test("entries a client added before the visitor do not matter", () => {
    const forged = `1.1.1.1, 8.8.8.8, ${VISITOR_IP}, ${EGRESS_IP}`;
    assert.deepEqual(resolveClientIp(request(forged, SECRET), digests), { ip: VISITOR_IP });
  });

  test("the visitor comes out in canonical form", () => {
    assert.deepEqual(
      resolveClientIp(request(`::ffff:${VISITOR_IP}, ${EGRESS_IP}`, SECRET), digests),
      { ip: VISITOR_IP },
    );
    assert.deepEqual(
      resolveClientIp(request(`2A00:1450:4001:80B::200E, ${EGRESS_IP}`, SECRET), digests),
      { ip: "2a00:1450:4001:80b:0:0:0:200e" },
    );
  });

  test("no secret configured: the header is ignored and reported (Render lost its secret)", () => {
    const req = request(`${VISITOR_IP}, ${EGRESS_IP}`, SECRET);
    assert.deepEqual(resolveClientIp(req, edgeSecretDigests([undefined, ""])), {
      ip: EGRESS_IP,
      rejected: "edge-secret-unconfigured",
    });
  });

  test("one more proxy in front of Render: the visitor slot holds the Vercel address", () => {
    // Documents the degradation: a shared bucket on the egress, never a client-chosen address
    const extraProxy = "104.16.0.1";
    const req = { ip: extraProxy, headers: request(undefined, SECRET).headers };
    req.headers["x-forwarded-for"] = `${VISITOR_IP}, ${EGRESS_IP}, ${extraProxy}`;
    assert.deepEqual(resolveClientIp(req, digests), { ip: EGRESS_IP });
  });

  test("no header: the peer, nothing to report", () => {
    assert.deepEqual(resolveClientIp(request(`${VISITOR_IP}, ${EGRESS_IP}`, undefined), digests), {
      ip: EGRESS_IP,
    });
  });

  test("a wrong secret falls back to the peer and is reported", () => {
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
        resolveClientIp(request(`${VISITOR_IP}, ${EGRESS_IP}`, secret), digests),
        { ip: EGRESS_IP, rejected: "edge-secret" },
        JSON.stringify(secret).slice(0, 40),
      );
    }
  });

  test("a forwarded chain that does not end at the peer falls back (proxy setup changed)", () => {
    for (const forwardedFor of [
      VISITOR_IP, // the last entry is not the peer
      `${VISITOR_IP}, 76.76.21.22`,
      `${EGRESS_IP}, ${VISITOR_IP}`,
    ]) {
      assert.deepEqual(
        resolveClientIp(request(forwardedFor, SECRET), digests),
        { ip: EGRESS_IP, rejected: "forwarded-chain" },
        forwardedFor,
      );
    }
  });

  test("an unusable visitor entry falls back to the peer", () => {
    for (const visitor of [
      "",
      " ",
      "unknown",
      "999.1.1.1",
      `${VISITOR_IP}:443`,
      "кирилиця",
      "🙂",
      "10.0.0.1",
      "127.0.0.1",
      "::1",
      "::ffff:127.0.0.1",
      "fe80::1%eth0",
      "203.0.113.7", // documentation range
    ]) {
      assert.deepEqual(
        resolveClientIp(request(`${visitor}, ${EGRESS_IP}`, SECRET), digests),
        { ip: EGRESS_IP, rejected: "forwarded-chain" },
        JSON.stringify(visitor),
      );
    }
  });

  test("a missing or oversized forwarded header falls back to the peer", () => {
    const entries = (count: number) =>
      [...Array.from({ length: count - 2 }, () => "8.8.8.8"), VISITOR_IP, EGRESS_IP].join(", ");
    assert.deepEqual(resolveClientIp(request(entries(MAX_FORWARDED_ENTRIES), SECRET), digests), {
      ip: VISITOR_IP,
    });
    for (const forwardedFor of [undefined, "", entries(MAX_FORWARDED_ENTRIES + 1)]) {
      assert.deepEqual(
        resolveClientIp(request(forwardedFor, SECRET), digests),
        { ip: EGRESS_IP, rejected: "forwarded-chain" },
        String(forwardedFor).slice(0, 40),
      );
    }
  });

  test("the peer is compared in canonical form", () => {
    const req = { ip: `::ffff:${EGRESS_IP}`, headers: request(undefined, SECRET).headers };
    req.headers["x-forwarded-for"] = `${VISITOR_IP}, ${EGRESS_IP}`;
    assert.deepEqual(resolveClientIp(req, digests), { ip: VISITOR_IP });
  });
});
