/**
 * Which client address a request counts against for rate limits.
 *
 * Requests from the site take two proxy hops: Vercel (the site's `/api` rewrite) and Render's
 * load balancer. Render appends the address it got the request from — a Vercel egress address
 * shared by many visitors — and that is `req.ip`. Vercel puts the visitor's own address in
 * X-Forwarded-For before it, but the API host is public too, so anyone can send the same
 * header. The forwarded visitor is used only when the request also carries the secret that
 * just the site's Vercel project adds (`EDGE_PROXY_SECRET`); anything else counts against
 * `req.ip`, as before.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { isIPv4, isIPv6 } from "node:net";
import { isPublicAddress } from "./safe-fetch.js";

export const EDGE_SECRET_HEADER = "x-adtell-edge-secret";

/** Vercel sends two entries (visitor, egress); a longer chain is not one we produced. */
export const MAX_FORWARDED_ENTRIES = 10;
const IPV6_GROUPS = 8;
const IPV6_GROUP_BITS = 16;
/** One home or mobile line owns a whole /64: a full address would give it 2^64 keys. */
const IPV6_KEY_PREFIX_BITS = 64;
const IPV6_KEY_PREFIX_GROUPS = IPV6_KEY_PREFIX_BITS / IPV6_GROUP_BITS;
const IPV4_MAPPED_MARKER = 0xffff;
const IPV4_MAPPED_MARKER_GROUP = 5;
const BYTE_BITS = 8;
const BYTE_MASK = 0xff;
const HEX = 16;

export type EdgeSecretDigests = readonly Buffer[];

/**
 * Why a request that carried the secret header still counts against `req.ip`: no secret is
 * configured here, the secret does not match, or the forwarded chain is not the expected one.
 */
export type ClientIpRejection = "edge-secret-unconfigured" | "edge-secret" | "forwarded-chain";

export interface ResolvedClientIp {
  readonly ip: string;
  readonly rejected?: ClientIpRejection;
}

export interface ClientIpRequest {
  readonly ip: string;
  readonly headers: IncomingHttpHeaders;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/**
 * Digests of the configured secrets (current and, during a rotation, previous), made once. An
 * empty value means "not set" (an emptied `_PREVIOUS` left in the host's settings).
 */
export function edgeSecretDigests(secrets: ReadonlyArray<string | undefined>): EdgeSecretDigests {
  return secrets
    .filter((secret): secret is string => secret !== undefined && secret !== "")
    .map(sha256);
}

/** Equal-length digests make the comparison constant-time whatever the header's length. */
function matchesEdgeSecret(header: string | string[], digests: EdgeSecretDigests): boolean {
  if (typeof header !== "string") return false;
  const digest = sha256(header);
  return digests.some((expected) => timingSafeEqual(expected, digest));
}

function ipv6Groups(address: string): number[] {
  let text = address.toLowerCase();
  // A dotted IPv4 tail (`::ffff:1.2.3.4`) is the last two groups
  const tailStart = text.lastIndexOf(":") + 1;
  const tail = text.slice(tailStart);
  if (isIPv4(tail)) {
    const [a = 0, b = 0, c = 0, d = 0] = tail.split(".").map(Number);
    const high = ((a << BYTE_BITS) | b).toString(HEX);
    const low = ((c << BYTE_BITS) | d).toString(HEX);
    text = `${text.slice(0, tailStart)}${high}:${low}`;
  }
  const [head = "", rest] = text.split("::");
  const headGroups = head ? head.split(":") : [];
  const restGroups = rest ? rest.split(":") : [];
  const zeros = rest === undefined ? 0 : IPV6_GROUPS - headGroups.length - restGroups.length;
  return [...headGroups, ...Array<string>(zeros).fill("0"), ...restGroups].map((group) =>
    Number.parseInt(group, HEX),
  );
}

function isIpv4Mapped(groups: readonly number[]): boolean {
  return (
    groups.slice(0, IPV4_MAPPED_MARKER_GROUP).every((group) => group === 0) &&
    groups[IPV4_MAPPED_MARKER_GROUP] === IPV4_MAPPED_MARKER
  );
}

/**
 * One spelling per address, or `undefined` for anything that is not one: IPv4 as it is,
 * IPv4-mapped IPv6 (dotted or hex) as IPv4, other IPv6 as eight lower-case groups without
 * leading zeros and without a zone id.
 */
export function canonicalIp(raw: string): string | undefined {
  if (isIPv4(raw)) return raw;
  const address = raw.split("%")[0] ?? "";
  if (!isIPv6(address)) return undefined;
  const groups = ipv6Groups(address);
  if (isIpv4Mapped(groups)) {
    const [high = 0, low = 0] = groups.slice(-2);
    return [high >> BYTE_BITS, high & BYTE_MASK, low >> BYTE_BITS, low & BYTE_MASK].join(".");
  }
  return groups.map((group) => group.toString(HEX)).join(":");
}

/** The rate-limit key of an address: IPv4 itself, IPv6 its /64 network. */
export function rateLimitKey(ip: string): string {
  const canonical = canonicalIp(ip) ?? ip;
  if (!canonical.includes(":")) return canonical;
  const prefix = canonical.split(":").slice(0, IPV6_KEY_PREFIX_GROUPS).join(":");
  return `${prefix}::/${IPV6_KEY_PREFIX_BITS}`;
}

/**
 * The visitor Vercel forwarded: the entry right before the one Render appended. The chain must
 * end at `peer` (= `req.ip`, the hop Render appended); if the proxy setup ever changes, this
 * falls back instead of trusting whatever entry ends up in that place.
 */
function forwardedVisitor(header: string | string[] | undefined, peer: string): string | undefined {
  if (typeof header !== "string") return undefined;
  const entries = header.split(",").map((entry) => entry.trim());
  if (entries.length < 2 || entries.length > MAX_FORWARDED_ENTRIES) return undefined;
  const [visitorEntry = "", lastEntry = ""] = entries.slice(-2);
  const last = canonicalIp(lastEntry);
  if (last === undefined || last !== canonicalIp(peer)) return undefined;
  const visitor = canonicalIp(visitorEntry);
  return visitor !== undefined && isPublicAddress(visitor) ? visitor : undefined;
}

/** The address a request counts against, and why a sent secret header was not used. */
export function resolveClientIp(
  req: ClientIpRequest,
  digests: EdgeSecretDigests,
): ResolvedClientIp {
  const secret = req.headers[EDGE_SECRET_HEADER];
  if (secret === undefined) return { ip: req.ip };
  if (digests.length === 0) return { ip: req.ip, rejected: "edge-secret-unconfigured" };
  if (!matchesEdgeSecret(secret, digests)) return { ip: req.ip, rejected: "edge-secret" };
  const visitor = forwardedVisitor(req.headers["x-forwarded-for"], req.ip);
  return visitor === undefined ? { ip: req.ip, rejected: "forwarded-chain" } : { ip: visitor };
}
