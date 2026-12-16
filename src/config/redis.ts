import type { Config } from "./schema.js";

export type RedisConfig = Pick<Config, "NODE_ENV" | "REDIS_URL">;

/** Where the Redis client connects: the URL's parts, so the client and the checks read one host. */
export type RedisTarget = {
  readonly host: string;
  readonly port: number;
  readonly username: string | undefined;
  readonly password: string | undefined;
  readonly tls: boolean;
};

const DEFAULT_REDIS_PORT = 6379;
const PLAIN_SCHEME = "redis:";
const TLS_SCHEME = "rediss:";

/** Every message names the variable only: the URL carries the password. */
const INVALID = "REDIS_URL must be a valid redis:// or rediss:// URL";

function decoded(part: string): string | undefined {
  if (part === "") return undefined;
  try {
    return decodeURIComponent(part);
  } catch {
    throw new Error(`${INVALID} (bad percent-encoding in the user or password)`);
  }
}

/**
 * Parses `REDIS_URL` with our own rules instead of handing the string to the client: the scheme,
 * the host and the credentials are checked here, and the client gets the same parts. An empty
 * value means «not set» (a blank left in the host's settings must not stop the start).
 */
export function parseRedisUrl(raw: string | undefined): RedisTarget | null {
  if (raw === undefined || raw.trim() === "") return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    // URL's own error carries the whole input, password included
    throw new Error(INVALID);
  }
  if (url.protocol !== PLAIN_SCHEME && url.protocol !== TLS_SCHEME) throw new Error(INVALID);
  // `redis:` is not a special scheme: an IPv6 host keeps its brackets in `hostname`
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  if (host === "") throw new Error(`${INVALID} (no host)`);
  if ((url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "") {
    throw new Error("REDIS_URL must not contain a path, a query or a fragment");
  }
  return {
    host,
    port: url.port === "" ? DEFAULT_REDIS_PORT : Number(url.port),
    username: decoded(url.username),
    password: decoded(url.password),
    tls: url.protocol === TLS_SCHEME,
  };
}

/**
 * Refuses a Redis URL that cannot be parsed, and a connection without TLS in production: the
 * password and the cached values would cross the network in clear text.
 */
export function checkRedisConfig(config: RedisConfig): void {
  const target = parseRedisUrl(config.REDIS_URL);
  if (target && config.NODE_ENV === "production" && !target.tls) {
    throw new Error("REDIS_URL must use rediss:// (TLS) in production");
  }
}
