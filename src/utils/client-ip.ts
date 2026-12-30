/**
 * Which client address a request counts against for rate limits.
 *
 * Render hands requests on through Cloudflare and an internal hop, so `req.ip` is a private
 * Render address that every request shares. The X-Forwarded-For chain ends with
 * `<who connected to Cloudflare>, <Cloudflare egress>, <Render internal>` (seen in the live
 * request log, 11.12.2026), and Cloudflare names the first of the three in `cf-connecting-ip`.
 *
 * - Through the site that is a Vercel egress address, shared by many visitors. The site's
 *   middleware adds the visitor's address in its own header, next to a secret only the site's
 *   Vercel project has (`EDGE_PROXY_SECRET`); the visitor counts only with that secret.
 *   X-Forwarded-For is never read for the visitor: Vercel at times passes a client's own
 *   entries on in it.
 * - Otherwise the key is the address Cloudflare appended, when `cf-connecting-ip` names the same
 *   one. A client can only add entries to the left of it.
 * - Anything else counts against `req.ip`, as before.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { isIPv4, isIPv6 } from "node:net";
import { isPublicAddress } from "./safe-fetch.js";

export const EDGE_SECRET_HEADER = "x-adtell-edge-secret";
/** The visitor's address, set by the site's middleware together with the secret. */
export const VISITOR_IP_HEADER = "x-adtell-visitor-ip";
/** Set by Cloudflare; Cloudflare refuses a request that sends its own. */
export const CF_CLIENT_HEADER = "cf-connecting-ip";

/** `<client>, <Cloudflare egress>, <Render internal>`: the end of every chain Render passes on. */
const DIRECT_CHAIN_TAIL = 3;
const IPV6_GROUPS = 8;
const IPV6_GROUP_BITS = 16;
/** One home or mobile line owns a whole /64: a full address would give it 2^64 keys. */
const IPV6_KEY_PREFIX_BITS = 64;
const IPV6_KEY_PREFIX_GROUPS = IPV6_KEY_PREFIX_BITS / IPV6_GROUP_BITS;
/** What the log keeps of an IPv6 address: its /48, usually one site. */
const IPV6_LOG_PREFIX_BITS = 48;
const IPV6_LOG_PREFIX_GROUPS = IPV6_LOG_PREFIX_BITS / IPV6_GROUP_BITS;
const IPV4_MAPPED_MARKER = 0xffff;
const IPV4_MAPPED_MARKER_GROUP = 5;
const BYTE_BITS = 8;
const BYTE_MASK = 0xff;
const HEX = 16;

export type EdgeSecretDigests = readonly Buffer[];

/**
 * Why a request did not get the key it seemed to ask for: a secret header came but no secret is
 * configured here or it does not match, the secret matched but the visitor header is not a
 * public address, or Cloudflare's header came with a chain of another shape.
 */
export type ClientIpRejection =
  "edge-secret-unconfigured" | "edge-secret" | "visitor-header" | "direct-shape";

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
export function matchesEdgeSecret(header: string | string[], digests: EdgeSecretDigests): boolean {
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
 * The network of an address, for the log: IPv4 as its /24 (`203.0.113.0`), IPv6 as its /48. It
 * shows one network behind a flood, not one person. Limits count the full address. A closed
 * socket has no address, whatever the types say: a log line must not throw for it.
 */
export function networkOf(ip: string | undefined): string {
  const canonical = ip === undefined ? undefined : canonicalIp(ip);
  if (canonical === undefined) return "unknown";
  if (!canonical.includes(":")) return canonical.replace(/\d+$/, "0");
  return `${canonical.split(":").slice(0, IPV6_LOG_PREFIX_GROUPS).join(":")}::`;
}

/** A single header value that is a public address, in canonical form. */
function publicAddress(value: string | string[] | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const ip = canonicalIp(value.trim());
  return ip !== undefined && isPublicAddress(ip) ? ip : undefined;
}

/**
 * The last `count` comma-separated entries, trimmed, or `undefined` when there are fewer. Read
 * from the end, so entries a client put in front cost nothing however many there are.
 */
function lastEntries(header: string, count: number): string[] | undefined {
  const entries: string[] = [];
  let end = header.length;
  while (entries.length < count) {
    const comma = end === 0 ? -1 : header.lastIndexOf(",", end - 1);
    entries.unshift(header.slice(comma + 1, end).trim());
    if (comma === -1) break;
    end = comma;
  }
  return entries.length === count ? entries : undefined;
}

/**
 * The address that connected to Cloudflare, when the chain has exactly the shape Render passes
 * on: the last entry is `req.ip` and private, the one before it public (Cloudflare's egress),
 * and the one before that public and named by `cf-connecting-ip`.
 */
function directClient(req: ClientIpRequest): string | undefined {
  const header = req.headers["x-forwarded-for"];
  if (typeof header !== "string") return undefined;
  const tail = lastEntries(header, DIRECT_CHAIN_TAIL);
  if (tail === undefined) return undefined;
  // Oldest first: an empty or missing entry fails its check below as `undefined`
  const [client, cloudflare, internal] = tail.map(canonicalIp);
  const peer = canonicalIp(req.ip);
  if (internal === undefined || internal !== peer || isPublicAddress(internal)) return undefined;
  if (cloudflare === undefined || !isPublicAddress(cloudflare)) return undefined;
  const named = publicAddress(req.headers[CF_CLIENT_HEADER]);
  return named !== undefined && named === client ? named : undefined;
}

/** Why a request carrying the secret header may not name its visitor, if it may not. */
function secretRejection(
  secret: string | string[],
  digests: EdgeSecretDigests,
): ClientIpRejection | undefined {
  if (digests.length === 0) return "edge-secret-unconfigured";
  return matchesEdgeSecret(secret, digests) ? undefined : "edge-secret";
}

/**
 * The address a request counts against, tried in order: the visitor the site's middleware
 * named (only with the secret), the address Cloudflare appended, `req.ip`. Each step that did
 * not apply although its header came is reported, the first one only.
 */
export function resolveClientIp(
  req: ClientIpRequest,
  digests: EdgeSecretDigests,
): ResolvedClientIp {
  let rejected: ClientIpRejection | undefined;
  const secret = req.headers[EDGE_SECRET_HEADER];
  if (secret !== undefined) {
    rejected = secretRejection(secret, digests);
    if (rejected === undefined) {
      const visitor = publicAddress(req.headers[VISITOR_IP_HEADER]);
      if (visitor !== undefined) return { ip: visitor };
      rejected = "visitor-header";
    }
  }
  const client = directClient(req);
  if (
    client === undefined &&
    rejected === undefined &&
    req.headers[CF_CLIENT_HEADER] !== undefined
  ) {
    rejected = "direct-shape";
  }
  const ip = client ?? req.ip;
  return rejected === undefined ? { ip } : { ip, rejected };
}
