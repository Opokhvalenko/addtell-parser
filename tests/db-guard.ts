/**
 * Pure check with no app imports, so `test-env.mjs` can run it before any test file
 * (and therefore before Prisma) is loaded.
 */
const LOCAL_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MONGODB_SCHEME = "mongodb://";

export const REFUSAL_PREFIX = "Refusing to run tests";

/** "[::1]:27017" -> "[::1]", "localhost:27019" -> "localhost" */
function stripPort(hostAndPort: string): string {
  if (hostAndPort.startsWith("[")) {
    const end = hostAndPort.indexOf("]");
    return end === -1 ? hostAndPort : hostAndPort.slice(0, end + 1);
  }
  const colon = hostAndPort.indexOf(":");
  return colon === -1 ? hostAndPort : hostAndPort.slice(0, colon);
}

/**
 * Hosts as the MongoDB driver reads them: the authority ends at the first "/", credentials end
 * at the last "@", and a seed list is comma-separated. WHATWG `new URL` reads some of these
 * strings differently (e.g. `localhost?@evil.com`), so it is not used here.
 * Returns null when the string is not a plain `mongodb://` URL.
 */
function hostsOf(databaseUrl: string): string[] | null {
  if (!databaseUrl.startsWith(MONGODB_SCHEME)) return null;
  const rest = databaseUrl.slice(MONGODB_SCHEME.length);
  const slash = rest.indexOf("/");
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  if (authority.includes("?") || authority.includes("#")) return null;
  const hostList = authority.slice(authority.lastIndexOf("@") + 1);
  if (!hostList) return null;
  return hostList.split(",").map(stripPort);
}

/**
 * Tests wipe collections, so they must never touch a shared or production database.
 * The error names hosts only: the URL can carry credentials.
 * Limit: with `replicaSet=` and no `directConnection=true`, the driver also follows the member
 * list stored in the local server; the default test URL pins `directConnection=true`.
 */
export function assertLocalTestDatabase(
  databaseUrl: string | undefined,
  nodeEnv: string | undefined,
): void {
  if (nodeEnv !== "test") {
    throw new Error(`${REFUSAL_PREFIX}: NODE_ENV must be "test" (got ${nodeEnv ?? "none"})`);
  }
  if (!databaseUrl) {
    throw new Error(`${REFUSAL_PREFIX}: DATABASE_URL is empty`);
  }
  // SRV records resolve to remote cluster members, never to a local container
  if (databaseUrl.startsWith("mongodb+srv:")) {
    throw new Error(`${REFUSAL_PREFIX}: mongodb+srv URLs point to a remote cluster`);
  }
  const hosts = hostsOf(databaseUrl);
  if (hosts === null) {
    throw new Error(`${REFUSAL_PREFIX}: DATABASE_URL is not a plain mongodb:// URL`);
  }
  const remote = hosts.filter((host) => !LOCAL_HOSTS.has(host));
  if (remote.length > 0) {
    throw new Error(
      `${REFUSAL_PREFIX}: DATABASE_URL must point to localhost (got host=${remote.join(",")})`,
    );
  }
}
