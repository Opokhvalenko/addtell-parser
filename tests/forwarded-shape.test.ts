import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { EDGE_SECRET_HEADER, VISITOR_IP_HEADER } from "../src/utils/client-ip.js";
import { forwardedShape, MAX_FORWARDED_ENTRIES } from "../src/utils/forwarded-shape.js";

/** Routable visitor addresses: documentation ranges count as internal (`res`). */
const VISITOR_IP = "93.184.216.34";
/** A Vercel egress address. */
const EGRESS_IP = "76.76.21.21";
/** Render's load balancer: the private peer that appends to X-Forwarded-For. */
const RENDER_HOP = "10.204.1.17";
const EDGE_SECRET = "ab".repeat(32);
/** Node's default limit for all request headers together. */
const HEADER_BYTES = 16 * 1024;
const QUIET = "vip=- cf=- real=- true=- vercel=- cfray=0 vid=0 proto=-";

function shapeOf(
  headers: Record<string, string | string[]>,
  ip = RENDER_HOP,
  remoteAddress = RENDER_HOP,
): string {
  return forwardedShape({ ip, headers, socket: { remoteAddress } });
}

const xffOf = (header: string, ip = RENDER_HOP) =>
  shapeOf({ "x-forwarded-for": header }, ip).split(" ")[0];

const chainOf = (length: number, entry = VISITOR_IP) => Array<string>(length).fill(entry).join(",");

describe("forwardedShape", () => {
  test("a direct request without X-Forwarded-For", () => {
    assert.equal(shapeOf({}), `xff=- peer=p10=ip edge=0 ${QUIET}`);
  });

  test("marks the last entry equal to req.ip", () => {
    assert.equal(xffOf(`${VISITOR_IP}, ${RENDER_HOP}`), "xff=pub,p10*");
    assert.equal(xffOf(`${VISITOR_IP}, ${EGRESS_IP}, ${RENDER_HOP}`), "xff=pub,pub,p10*");
    assert.equal(xffOf(`${RENDER_HOP}, ${VISITOR_IP}, ${RENDER_HOP}`), "xff=p10,pub,p10*");
    assert.equal(xffOf(`${RENDER_HOP}, ${RENDER_HOP}`), "xff=p10,p10*");
    assert.equal(xffOf(`${VISITOR_IP}, ${RENDER_HOP}`, EGRESS_IP), "xff=pub,p10");
  });

  test("a req.ip that is not an address marks nothing", () => {
    assert.equal(
      shapeOf({ "x-forwarded-for": `${VISITOR_IP}, not-an-ip` }, "not-an-ip", "not-an-ip"),
      `xff=pub,bad peer=bad edge=0 ${QUIET}`,
    );
  });

  test("names each range by its class", () => {
    assert.equal(
      xffOf("172.16.0.1, 192.168.1.1, 100.64.0.1, 127.0.0.1, 169.254.1.1, ::1, fe80::1%eth0"),
      "xff=p172,p192,cgnat,lo,ll,lo,ll",
    );
    assert.equal(
      xffOf("fd00::1, 2001:4860:4860::8888, ::ffff:5db8:d822, ::ffff:a00:1, 203.0.113.5"),
      "xff=v6p,pub,pub,p10,res",
    );
    assert.equal(
      xffOf(`unknown, , ${VISITOR_IP}:443, [2001:db8::1]:443`),
      "xff=bad,empty,port,port",
    );
  });

  test("a hex-mapped or zone-id spelling of req.ip still gets the mark", () => {
    assert.equal(xffOf(`${VISITOR_IP}, ::ffff:acc:111`), "xff=pub,p10*");
    assert.equal(xffOf("fe80::1%eth0", "fe80::1"), "xff=ll*");
  });

  test("classifies up to the entry limit, then gives only the count", () => {
    assert.equal(
      xffOf(chainOf(MAX_FORWARDED_ENTRIES)),
      `xff=${chainOf(MAX_FORWARDED_ENTRIES, "pub")}`,
    );
    assert.equal(xffOf(chainOf(MAX_FORWARDED_ENTRIES + 1)), `xff=n${MAX_FORWARDED_ENTRIES + 1}`);
    assert.equal(xffOf(chainOf(2000)), "xff=n2000");
    assert.equal(xffOf(",".repeat(HEADER_BYTES)), `xff=n${HEADER_BYTES + 1}`);
  });

  test("one huge entry is a class too", () => {
    const huge = "[".repeat(HEADER_BYTES);
    assert.equal(
      shapeOf({ "x-forwarded-for": huge, "x-real-ip": huge }),
      "xff=bad peer=p10=ip edge=0 vip=- cf=- real=? true=- vercel=- cfray=0 vid=0 proto=-",
    );
  });

  test("a repeated header and a missing socket", () => {
    assert.equal(
      shapeOf({ "x-forwarded-for": [VISITOR_IP, RENDER_HOP] }),
      `xff=? peer=p10=ip edge=0 ${QUIET}`,
    );
    assert.equal(
      forwardedShape({ ip: RENDER_HOP, headers: {}, socket: {} }),
      `xff=- peer=- edge=0 ${QUIET}`,
    );
    assert.equal(forwardedShape({ ip: RENDER_HOP, headers: {} }), `xff=- peer=- edge=0 ${QUIET}`);
    assert.match(shapeOf({}, RENDER_HOP, "::ffff:10.204.1.17"), / peer=p10=ip /);
    assert.match(shapeOf({}, RENDER_HOP, "10.0.0.9"), / peer=p10 /);
  });

  test("other client-address headers by position from the right", () => {
    const shape = shapeOf({
      "x-forwarded-for": `${VISITOR_IP}, ${EGRESS_IP}, ${RENDER_HOP}`,
      "cf-connecting-ip": VISITOR_IP,
      "x-real-ip": ` ${EGRESS_IP} `,
      "true-client-ip": "8.8.8.8",
      "x-vercel-forwarded-for": `::ffff:${VISITOR_IP}`,
      "cf-ray": "abc",
      "x-vercel-id": "fra1::xyz",
      "x-forwarded-proto": "https",
      [EDGE_SECRET_HEADER]: EDGE_SECRET,
      [VISITOR_IP_HEADER]: VISITOR_IP,
    });
    assert.equal(
      shape,
      "xff=pub,pub,p10* peer=p10=ip edge=1 vip=pub cf=-3 real=-2 true=? vercel=-3 cfray=1 vid=1 proto=https",
    );
  });

  test("an address header with no chain to place it in", () => {
    assert.match(shapeOf({ "cf-connecting-ip": VISITOR_IP }), / cf=x /);
    assert.match(
      shapeOf({ "x-forwarded-for": chainOf(MAX_FORWARDED_ENTRIES + 1), "x-real-ip": VISITOR_IP }),
      / real=x /,
    );
    assert.match(
      shapeOf({ "x-forwarded-for": VISITOR_IP, "true-client-ip": [VISITOR_IP, VISITOR_IP] }),
      / true=\? /,
    );
    assert.match(
      shapeOf({ "x-forwarded-for": [VISITOR_IP, RENDER_HOP], "x-real-ip": VISITOR_IP }),
      /^xff=\? .* real=x /,
    );
  });

  test("the visitor header by its class, never its value", () => {
    const vip = (value: string | string[]) => shapeOf({ [VISITOR_IP_HEADER]: value }).split(" ")[3];
    assert.equal(vip(` ${VISITOR_IP} `), "vip=pub");
    assert.equal(vip(`::ffff:${VISITOR_IP}`), "vip=pub");
    assert.equal(vip("192.0.2.1"), "vip=res");
    assert.equal(vip("100.64.0.1"), "vip=cgnat");
    assert.equal(vip("10.0.0.1"), "vip=p10");
    assert.equal(vip(`${VISITOR_IP}:443`), "vip=port");
    assert.equal(vip(`${VISITOR_IP}, ${VISITOR_IP}`), "vip=bad");
    assert.equal(vip(""), "vip=empty");
    assert.equal(vip([VISITOR_IP]), "vip=?");
    assert.equal(vip("1".repeat(HEADER_BYTES)), "vip=bad");
  });

  test("an unexpected protocol is never echoed", () => {
    assert.match(shapeOf({ "x-forwarded-proto": "javascript" }), / proto=\?$/);
    assert.match(shapeOf({ "x-forwarded-proto": "http" }), / proto=http$/);
  });

  test("holds fixed tokens only, whatever the headers carry", () => {
    const shape = shapeOf(
      {
        "x-forwarded-for": `<script>, ${VISITOR_IP}, 2001:4860:4860::8888, ::ffff:5db8:d822, fe80::1%eth0`,
        "cf-connecting-ip": "<b>",
        [VISITOR_IP_HEADER]: "<i>",
        "x-real-ip": VISITOR_IP,
        "x-forwarded-proto": "https\nforged=1",
      },
      VISITOR_IP,
      VISITOR_IP,
    );
    assert.equal(
      shape,
      "xff=bad,pub,pub,pub*,ll peer=pub=ip edge=0 vip=bad cf=? real=-2 true=- vercel=- cfray=0 vid=0 proto=?",
    );
  });
});
