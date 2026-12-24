import { createLogGate } from "./log-gate.js";

/**
 * The commands the cache sends. ioredis' client fits it; tests pass a spy. Knows nothing about
 * what is cached: the caller gives the key, the value check and the load.
 */
export interface RedisCacheClient {
  readonly status: string;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, unit: "PX", ttlMs: number): Promise<unknown>;
}

type Log = { warn: (obj: object, msg: string) => void };

/** At most this many GET + SET a process sends a UTC day: an abuse bound, not a quota tracker. */
export const REDIS_DAILY_COMMAND_CAP = 10_000;
/** Timeouts and server errors in a row that open the breaker. */
export const REDIS_BREAKER_FAILURES = 3;
/** How long an open breaker skips Redis before one probe command decides. */
export const REDIS_BREAKER_OPEN_MS = 30_000;
/** An entry stamped later than now by more than this (clock skew between instances) is invalid. */
export const REDIS_MAX_CLOCK_SKEW_MS = 5_000;
/**
 * A value whose JSON `{ at, value }` is larger (UTF-8 bytes) is not written. The database is shared
 * with the ServiceDesk queues and runs with eviction off, so AdTell must stay small: live stats keys
 * are at most `TINYBIRD_DAILY_STATS_READS` (default 300) × 64 KB ≈ 19 MB.
 */
export const REDIS_MAX_ENTRY_BYTES = 64 * 1024;
/** Read and write errors are logged at most this often. */
export const REDIS_CACHE_LOG_INTERVAL_MS = 60_000;

const DAY_MS = 86_400_000;
/** ioredis' message for a command that hit `commandTimeout`. */
const COMMAND_TIMEOUT_MESSAGE = "Command timed out";
/** redis-errors' class name for an error reply from the server (e.g. a refused command). */
const SERVER_ERROR_NAME = "ReplyError";

/** Only these mean «Redis is in trouble»; a command refused while not connected does not. */
function isBreakerFailure(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.message === COMMAND_TIMEOUT_MESSAGE || err.name === SERVER_ERROR_NAME)
  );
}

/** The error's code (TIMEOUT for a command timeout), never its message: messages carry the host. */
export function redisErrorCode(err: unknown): string {
  if (err instanceof Error) {
    if (err.message === COMMAND_TIMEOUT_MESSAGE) return "TIMEOUT";
    const code = (err as Error & { code?: unknown }).code;
    return typeof code === "string" ? code : err.name;
  }
  return "unknown";
}

export interface RedisGuard {
  /** Whether a command may be sent now; a true answer counts it against the daily cap. */
  allow(status: string): boolean;
  succeeded(): void;
  failed(err: unknown): void;
}

/**
 * Decides before each command whether it is sent:
 * - not connected (`status !== "ready"`) → skipped, not counted as a failure;
 * - breaker: after `failures` timeouts or server errors in a row, Redis is skipped for `openMs`;
 *   then exactly one probe is let through: success closes the breaker, failure opens it again.
 *   Any success resets the count. An outage so costs at most `failures` commands, then 1 per
 *   `openMs`. A command sent before the breaker opened may still answer while it is open: a
 *   success closes it (Redis did answer), a failure only counts toward the next opening; no
 *   ticket is kept per command;
 * - daily cap: at most `dailyCap` commands per UTC day, then skipped until midnight UTC.
 */
export function createRedisGuard(opts: {
  failures?: number;
  openMs?: number;
  dailyCap?: number;
  now?: () => number;
  onCapReached?: () => void;
}): RedisGuard {
  const failuresToOpen = opts.failures ?? REDIS_BREAKER_FAILURES;
  const openMs = opts.openMs ?? REDIS_BREAKER_OPEN_MS;
  const dailyCap = opts.dailyCap ?? REDIS_DAILY_COMMAND_CAP;
  const now = opts.now ?? Date.now;

  let failuresInRow = 0;
  let openUntil: number | null = null;
  let probing = false;
  let day = -1;
  let sentToday = 0;
  let capReported = false;

  return {
    allow(status) {
      if (status !== "ready") return false;
      const at = now();
      const today = Math.floor(at / DAY_MS);
      if (today !== day) {
        day = today;
        sentToday = 0;
        capReported = false;
      }
      if (sentToday >= dailyCap) {
        if (!capReported) {
          capReported = true;
          opts.onCapReached?.();
        }
        return false;
      }
      if (openUntil !== null) {
        if (at < openUntil || probing) return false;
        probing = true;
      }
      sentToday += 1;
      return true;
    },
    succeeded() {
      failuresInRow = 0;
      openUntil = null;
      probing = false;
    },
    failed(err) {
      const counts = isBreakerFailure(err);
      if (probing) {
        probing = false;
        // A failed probe opens the breaker again; a probe refused for another reason (the
        // connection dropped) leaves it half-open, so the next command probes
        if (counts) openUntil = now() + openMs;
        return;
      }
      if (!counts) return;
      failuresInRow += 1;
      if (failuresInRow >= failuresToOpen) {
        failuresInRow = 0;
        openUntil = now() + openMs;
      }
    },
  };
}

/** What is stored under a key: `at` = when the value was loaded from the store (ms). */
export type RedisEntry<T> = { at: number; value: T };

/**
 * Per-call rules for one key, when they depend on the request (a stats range that has not ended
 * yet). Each one left out keeps the cache's behaviour.
 */
export interface RedisCachePolicy<T> {
  /** How long an entry loaded at `at` is fresh; default the cache's `freshMs`. */
  freshMs?: (at: number) => number;
  /** Whether a loaded value is written, given the `at` it would be stamped with; default true. */
  keep?: (value: T, at: number) => boolean;
}

export interface RedisCache<T> {
  /**
   * A valid entry under `key` (fresh or only kept), or undefined: absent, bad, or an error.
   * `isValid` checks the value read back; it is per call, since what is valid depends on the
   * request (the stats columns, the summary's days).
   */
  read(
    key: string,
    isValid: (value: unknown) => value is T,
    policy?: RedisCachePolicy<T>,
  ): Promise<(RedisEntry<T> & { fresh: boolean }) | undefined>;
  /** Stores `value` with the time it was loaded; never awaited by a request, never throws. */
  write(key: string, value: T, at?: number): void;
  /**
   * A fresh value from Redis, else `load()`, whose result is then written. Load errors pass.
   * Before a load, `onNotFresh` gets what the read found: a valid but not fresh value, or
   * undefined (no entry, a bad one, or Redis skipped); a caller can fall back on it without a
   * second GET. `policy` changes the freshness and whether the loaded value is written.
   */
  through(
    key: string,
    load: () => Promise<T>,
    isValid: (value: unknown) => value is T,
    onNotFresh?: (kept: T | undefined) => void,
    policy?: RedisCachePolicy<T>,
  ): Promise<T>;
  /** Resolves once the writes started so far are done (tests and the close hook). */
  settled(): Promise<void>;
}

/**
 * The second cache level: values in Redis under `<namespace>:<key>` with a TTL, readable by
 * another process or after a restart. Fail-open: any Redis problem is a miss, never an error.
 * Failures of `load` are never written.
 */
export function createRedisCache<T>(opts: {
  client: RedisCacheClient;
  namespace: string;
  /** How long after `at` a value is served as fresh. */
  freshMs: number;
  /** The key's TTL in Redis (≥ freshMs; longer keeps a fallback value). */
  keepMs: number;
  guard: RedisGuard;
  log: Log;
  now?: () => number;
}): RedisCache<T> {
  const now = opts.now ?? Date.now;
  const mayLog = createLogGate(REDIS_CACHE_LOG_INTERVAL_MS, now);
  // Its own gate: an error burst must not hide a skipped write, and the other way round
  const mayLogSkip = createLogGate(REDIS_CACHE_LOG_INTERVAL_MS, now);
  const pending = new Set<Promise<void>>();
  const fullKey = (key: string) => `${opts.namespace}:${key}`;

  function report(op: "get" | "set", err: unknown) {
    opts.guard.failed(err);
    // The code only: messages and keys stay out of the logs
    if (mayLog()) opts.log.warn({ op, code: redisErrorCode(err) }, "[redis] cache command failed");
  }

  function parse(raw: string, isValid: (value: unknown) => value is T): RedisEntry<T> | undefined {
    let entry: unknown;
    try {
      entry = JSON.parse(raw);
    } catch {
      return undefined;
    }
    if (typeof entry !== "object" || entry === null || !("at" in entry) || !("value" in entry)) {
      return undefined;
    }
    const { at, value } = entry;
    if (typeof at !== "number" || !Number.isFinite(at)) return undefined;
    if (at > now() + REDIS_MAX_CLOCK_SKEW_MS) return undefined;
    if (!isValid(value)) return undefined;
    return { at, value };
  }

  async function read(
    key: string,
    isValid: (value: unknown) => value is T,
    policy?: RedisCachePolicy<T>,
  ) {
    if (!opts.guard.allow(opts.client.status)) return undefined;
    let raw: string | null;
    try {
      raw = await opts.client.get(fullKey(key));
    } catch (err) {
      report("get", err);
      return undefined;
    }
    opts.guard.succeeded();
    if (raw === null) return undefined;
    const entry = parse(raw, isValid);
    if (!entry) return undefined;
    const freshMs = policy?.freshMs?.(entry.at) ?? opts.freshMs;
    return { ...entry, fresh: now() - entry.at < freshMs };
  }

  function write(key: string, value: T, at: number = now()) {
    const json = JSON.stringify({ at, value } satisfies RedisEntry<T>);
    const bytes = Buffer.byteLength(json);
    // Before the guard: a skipped write sends nothing, so it costs no command of the daily cap
    if (bytes > REDIS_MAX_ENTRY_BYTES) {
      if (mayLogSkip()) {
        opts.log.warn(
          { op: "set", bytes, limitBytes: REDIS_MAX_ENTRY_BYTES },
          "[redis] cache value too large, not written",
        );
      }
      return;
    }
    if (!opts.guard.allow(opts.client.status)) return;
    let sent: Promise<unknown>;
    try {
      sent = opts.client.set(fullKey(key), json, "PX", opts.keepMs);
    } catch (err) {
      report("set", err);
      return;
    }
    const tracked: Promise<void> = sent.then(
      () => opts.guard.succeeded(),
      (err: unknown) => report("set", err),
    );
    pending.add(tracked);
    void tracked.finally(() => pending.delete(tracked));
  }

  return {
    read,
    write,
    async through(key, load, isValid, onNotFresh, policy) {
      const entry = await read(key, isValid, policy);
      if (entry?.fresh) return entry.value;
      onNotFresh?.(entry?.value);
      const value = await load();
      // One stamp for the decision and the entry: they cannot see two different times
      const at = now();
      if (policy?.keep?.(value, at) ?? true) write(key, value, at);
      return value;
    },
    async settled() {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
  };
}
