/**
 * Where DATABASE_URL points. Pure and dependency-free, so `tests/test-env.mjs` can run it before
 * any test file (and therefore before Prisma) is loaded. Shared by the app start-up guard, the
 * write scripts and the test guard, so all three read the same hosts.
 */
import type { Config } from "./schema.js";

export type DatabaseConfig = Pick<Config, "NODE_ENV" | "DATABASE_URL">;

export const LOCAL_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

const MONGODB_SCHEME = "mongodb://";

/** A local seed-list entry: exactly one of LOCAL_HOSTS with an optional all-digit port. */
const LOCAL_ENTRY = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/;

/**
 * One seed-list entry that is safe to print: a hostname, an IPv4 address or a bracketed IPv6
 * address, with an optional all-digit port. Anything else may be a piece of a password.
 */
const PRINTABLE_HOST =
  /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])(?::\d+)?$/;

/** "[::1]:27017" -> "[::1]", "localhost:27019" -> "localhost" */
function stripPort(hostAndPort: string): string {
  if (hostAndPort.startsWith("[")) {
    const end = hostAndPort.indexOf("]");
    if (end === -1) return hostAndPort;
    return hostAndPort.slice(0, end + 1);
  }
  const colon = hostAndPort.indexOf(":");
  if (colon === -1) return hostAndPort;
  return hostAndPort.slice(0, colon);
}

/**
 * Seed-list entries (host with port): the authority ends at the first "/", credentials end at
 * the last "@", and a seed list is comma-separated. WHATWG `new URL` reads some of these strings
 * differently (e.g. `localhost?@evil.com`), so it is not used here. Clients disagree on an "@"
 * after the first "/" (the Node driver lets a user name contain "/", so `localhost/@evil.com`
 * would connect to evil.com), so such a URL is not read at all.
 * Returns null when the string is not a plain `mongodb://` URL.
 */
function seedListOf(databaseUrl: string): string[] | null {
  if (!databaseUrl.startsWith(MONGODB_SCHEME)) return null;
  const rest = databaseUrl.slice(MONGODB_SCHEME.length);
  const slash = rest.indexOf("/");
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  if (authority.includes("?") || authority.includes("#")) return null;
  if (slash !== -1 && rest.includes("@", slash)) return null;
  const hostList = authority.slice(authority.lastIndexOf("@") + 1);
  if (!hostList) return null;
  return hostList.split(",");
}

/** Hosts without ports, or null when the string is not a plain `mongodb://` URL. */
export function databaseHosts(databaseUrl: string): string[] | null {
  const seedList = seedListOf(databaseUrl);
  if (seedList === null) return null;
  return seedList.map(stripPort);
}

/**
 * True only for a plain `mongodb://` URL whose every seed-list entry is exactly localhost,
 * 127.0.0.1 or [::1] with an optional all-digit port (`localhost:abc` or `[::1]x` are not local).
 */
export function isLocalDatabaseUrl(databaseUrl: string): boolean {
  const seedList = seedListOf(databaseUrl);
  if (seedList === null) return false;
  return seedList.every((entry) => LOCAL_ENTRY.test(entry));
}

/**
 * The non-local part of the URL for an error message: `host=a,b`. The URL can carry credentials,
 * and an unescaped "/" or "," in a password moves part of it into the seed list, so a host is
 * printed only when every entry looks like a host.
 */
export function remoteHostsLabel(databaseUrl: string): string {
  const seedList = seedListOf(databaseUrl);
  if (seedList === null) return "not a plain mongodb:// URL";
  if (!seedList.every((entry) => PRINTABLE_HOST.test(entry))) return "host could not be read";
  const remote = seedList.map(stripPort).filter((host) => !LOCAL_HOSTS.has(host));
  return `host=${remote.join(",")}`;
}

/**
 * Outside production the app may only use a local database: the local `.env` once pointed at
 * the production cluster, so `npm run dev` wrote there. Production (set by the Dockerfile) may
 * use any URL. Runs in `loadConfig()`, before Fastify, Prisma or the scheduler start.
 */
export function checkDatabaseConfig(config: DatabaseConfig): void {
  if (config.NODE_ENV === "production") return;
  if (isLocalDatabaseUrl(config.DATABASE_URL)) return;
  throw new Error(
    `DATABASE_URL must point to a local database outside production (got ${remoteHostsLabel(config.DATABASE_URL)})`,
  );
}
