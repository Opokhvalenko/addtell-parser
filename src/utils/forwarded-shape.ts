/**
 * What the forwarding headers of a request look like, for the request log, with no address and
 * no header text in it. It shows which proxies a real request passed (Vercel, Cloudflare,
 * Render) and what each wrote, the evidence behind the rate-limit key in `client-ip.ts`.
 */
import { BlockList } from "node:net";
import {
  type ClientIpRequest,
  canonicalIp,
  EDGE_SECRET_HEADER,
  VISITOR_IP_HEADER,
} from "./client-ip.js";
import { isPublicAddress } from "./safe-fetch.js";

export interface ShapeRequest extends ClientIpRequest {
  readonly socket?: { readonly remoteAddress?: string | undefined };
}

/** More X-Forwarded-For entries than the log classifies one by one. */
export const MAX_FORWARDED_ENTRIES = 10;

type IpFamily = "ipv4" | "ipv6";
type RangeClass = "p10" | "p172" | "p192" | "cgnat" | "lo" | "ll" | "v6p";
/** `res`: a non-public range with no name of its own (documentation, multicast, …). */
type EntryClass = RangeClass | "pub" | "res" | "port" | "bad" | "empty";

function subnets(...ranges: ReadonlyArray<readonly [string, number, IpFamily]>): BlockList {
  const list = new BlockList();
  for (const [network, prefix, family] of ranges) list.addSubnet(network, prefix, family);
  return list;
}

/** Address ranges a log line names instead of the address; checked in this order. */
const RANGE_CLASSES: ReadonlyArray<readonly [RangeClass, BlockList]> = [
  ["p10", subnets(["10.0.0.0", 8, "ipv4"])],
  ["p172", subnets(["172.16.0.0", 12, "ipv4"])],
  ["p192", subnets(["192.168.0.0", 16, "ipv4"])],
  ["cgnat", subnets(["100.64.0.0", 10, "ipv4"])],
  ["lo", subnets(["127.0.0.0", 8, "ipv4"], ["::1", 128, "ipv6"])],
  ["ll", subnets(["169.254.0.0", 16, "ipv4"], ["fe80::", 10, "ipv6"])],
  ["v6p", subnets(["fc00::", 7, "ipv6"])],
];

/** `a.b.c.d:port` or `[v6]:port`: an address with a port is not an address to `canonicalIp`. */
const WITH_PORT = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[[\da-f:.]+\]):\d{1,5}$/i;

/**
 * Headers some proxies use for the client address, by their short name in the shape. Temporary:
 * they go once the live check of the visitor header is done.
 */
const CLIENT_ADDRESS_HEADERS = [
  ["cf", "cf-connecting-ip"],
  ["real", "x-real-ip"],
  ["true", "true-client-ip"],
  ["vercel", "x-vercel-forwarded-for"],
] as const;
const ALLOWED_PROTOCOLS: ReadonlySet<string> = new Set(["http", "https"]);
/** The header is not there. */
const ABSENT = "-";
/** The header is there but is not one value we can describe, or its address is not in the chain. */
const UNKNOWN = "?";
/**
 * There is no chain to place the address in: X-Forwarded-For is absent, too long, or not a
 * single string.
 */
const NO_CHAIN = "x";

/** The class of one address: a range name, never the address itself. */
function entryClass(entry: string, ip: string | undefined): EntryClass {
  if (entry === "") return "empty";
  if (ip === undefined) return WITH_PORT.test(entry) ? "port" : "bad";
  const family: IpFamily = ip.includes(":") ? "ipv6" : "ipv4";
  const range = RANGE_CLASSES.find(([, list]) => list.check(ip, family));
  if (range !== undefined) return range[0];
  return isPublicAddress(ip) ? "pub" : "res";
}

/** Counted before any split, so a huge header costs one scan and no array. */
function countEntries(header: string): number {
  let count = 1;
  for (let comma = header.indexOf(","); comma !== -1; comma = header.indexOf(",", comma + 1)) {
    count++;
  }
  return count;
}

/** The last position whose address equals `ip`, or -1. */
function lastIndexOfIp(chain: ReadonlyArray<string | undefined>, ip: string | undefined): number {
  return ip === undefined ? -1 : chain.lastIndexOf(ip);
}

function flag(value: string | string[] | undefined): string {
  return value === undefined ? "0" : "1";
}

interface ChainShape {
  readonly field: string;
  /** The canonical address of each entry; only when the chain was short enough to classify. */
  readonly chain?: ReadonlyArray<string | undefined>;
}

/**
 * Node joins a repeated X-Forwarded-For into one comma list, so a client's own entries and the
 * ones proxies append look alike here; an array only comes from a caller other than Node.
 */
function chainShape(header: string | string[] | undefined, ip: string | undefined): ChainShape {
  if (header === undefined) return { field: ABSENT };
  if (typeof header !== "string") return { field: UNKNOWN };
  const count = countEntries(header);
  if (count > MAX_FORWARDED_ENTRIES) return { field: `n${count}` };
  const entries = header.split(",").map((entry) => entry.trim());
  const chain = entries.map(canonicalIp);
  const marked = lastIndexOfIp(chain, ip);
  const field = entries
    .map((entry, i) => `${entryClass(entry, chain[i])}${i === marked ? "*" : ""}`)
    .join(",");
  return { field, chain };
}

/**
 * The class of the visitor header the site's middleware sets. Temporary, like the positions:
 * it shows on the live check that a forged value never arrives as a public address.
 */
function visitorShape(value: string | string[] | undefined): string {
  if (value === undefined) return ABSENT;
  if (typeof value !== "string") return UNKNOWN;
  const entry = value.trim();
  return entryClass(entry, canonicalIp(entry));
}

function peerShape(remote: string | undefined, ip: string | undefined): string {
  if (remote === undefined) return ABSENT;
  const remoteIp = canonicalIp(remote);
  const isReqIp = remoteIp !== undefined && remoteIp === ip;
  return `${entryClass(remote, remoteIp)}${isReqIp ? "=ip" : ""}`;
}

/** `-1` is the last chain entry, `-2` the one before. */
function positionFromRight(
  value: string | string[] | undefined,
  chain: ReadonlyArray<string | undefined> | undefined,
): string {
  if (value === undefined) return ABSENT;
  if (chain === undefined) return NO_CHAIN;
  if (typeof value !== "string") return UNKNOWN;
  const at = lastIndexOfIp(chain, canonicalIp(value.trim()));
  return at === -1 ? UNKNOWN : String(at - chain.length);
}

/** Exactly `http` or `https`; anything else, a comma list from several hops too, is `?`. */
function protocolShape(value: string | string[] | undefined): string {
  if (value === undefined) return ABSENT;
  return typeof value === "string" && ALLOWED_PROTOCOLS.has(value) ? value : UNKNOWN;
}

/**
 * The class of each X-Forwarded-For entry (`*` after the last one equal to `req.ip`; `n<count>`
 * alone when there are too many to classify), the socket peer's class (`=ip` when it is
 * `req.ip`), whether the edge secret header came, the class of the visitor header, where other
 * client-address headers sit in the chain counted from the right, and three presence or
 * allowlisted fields.
 * Example:
 * `xff=pub,pub,pub,p10* peer=lo edge=1 vip=pub cf=-3 real=- true=-3 vercel=-4 cfray=1 vid=1 proto=https`.
 */
export function forwardedShape(req: ShapeRequest): string {
  const ip = canonicalIp(req.ip);
  const { field: xff, chain } = chainShape(req.headers["x-forwarded-for"], ip);
  const positions = CLIENT_ADDRESS_HEADERS.map(
    ([name, header]) => `${name}=${positionFromRight(req.headers[header], chain)}`,
  );
  return [
    `xff=${xff}`,
    `peer=${peerShape(req.socket?.remoteAddress, ip)}`,
    `edge=${flag(req.headers[EDGE_SECRET_HEADER])}`,
    `vip=${visitorShape(req.headers[VISITOR_IP_HEADER])}`,
    ...positions,
    `cfray=${flag(req.headers["cf-ray"])}`,
    `vid=${flag(req.headers["x-vercel-id"])}`,
    `proto=${protocolShape(req.headers["x-forwarded-proto"])}`,
  ].join(" ");
}
