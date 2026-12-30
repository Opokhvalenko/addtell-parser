import type { ClickHouseClient } from "@clickhouse/client";
import type { FastifyInstance } from "fastify";
import { countCollection } from "../../utils/mongo-count.js";
import { ANALYTICS_EVENT_COLLECTION } from "../../utils/mongo-ttl.js";
import { type ReadBudget, ReadBudgetExceededError, type ReadShare } from "./read-budget.js";
import type { StatsRequest } from "./stats-keys.js";
import { mongoStatsPipeline } from "./stats-mongo.js";
import { clickhouseStatsQuery, formatQueryParam, toClickHouseDateTime } from "./stats-sql.js";
import type { StatRow } from "./types.js";

// Re-exported: the store is where the rest of the app reads them from
export {
  BID_RESPONSE_EVENT,
  GROUP_KEYS,
  type GroupKey,
  METRIC_KEYS,
  type MetricKey,
  type StatsRequest,
  WIN_EVENTS,
} from "./stats-keys.js";

/** One stored event; every field is filled, so both stores get the same shape. */
export type AnalyticsRow = {
  ts: Date;
  event: string;
  adapter: string;
  adUnitCode: string;
  bidder: string;
  creativeId: string;
  cpm: number;
  cur: string;
  uid: string;
  sid: string;
  page: string;
  ref: string;
  adomain: string[];
};

export interface AnalyticsStore {
  readonly name: "mongo" | "clickhouse" | "tinybird";
  insert(rows: AnalyticsRow[]): Promise<void>;
  /**
   * `share` says which budget the read spends, `client` (an address) whose part of it; only the
   * Tinybird store counts them.
   */
  stats(query: StatsRequest, share: ReadShare, client?: string): Promise<StatRow[]>;
  /** How many events the store holds; a store without it has no stored cap. */
  countStored?(): Promise<number>;
}

/** MongoDB (the same Atlas database as the rest of the app); old events expire via a TTL index. */
export function mongoStore(app: FastifyInstance): AnalyticsStore {
  return {
    name: "mongo",
    async insert(rows) {
      await app.prisma.analyticsEvent.createMany({ data: rows });
    },
    // `count` without a query reads the collection metadata: no scan, cheap on every refresh
    countStored: () => countCollection(app.prisma, ANALYTICS_EVENT_COLLECTION),
    async stats(q) {
      const rows = await app.prisma.analyticsEvent.aggregateRaw({
        pipeline: mongoStatsPipeline(q),
      });
      return toStatRows(rows);
    },
  };
}

/** ClickHouse: used only when ANALYTICS_STORE=clickhouse (e.g. locally via docker-compose). */
export function clickhouseStore(app: FastifyInstance, client: ClickHouseClient): AnalyticsStore {
  const table = `${chId(app.config.CLICKHOUSE_DB || "adtell")}.${chId(app.config.CLICKHOUSE_TABLE || "events")}`;

  return {
    name: "clickhouse",
    async insert(rows) {
      await client.insert({
        table,
        values: rows.map(toClickHouseRow),
        format: "JSONEachRow",
      });
    },
    async stats(q) {
      const { sql, params } = clickhouseStatsQuery(q, table);
      const res = await client.query({
        query: sql,
        format: "JSONEachRow",
        // Counts as JSON numbers, like the MongoDB store (ClickHouse quotes 64-bit integers)
        clickhouse_settings: { output_format_json_quote_64bit_integers: 0 },
        query_params: params,
      });
      return toStatRows(await res.json());
    },
  };
}

/**
 * Tinybird itself refused a read (HTTP 429: the organization's daily requests are spent, by the
 * CLI or the UI too). Unlike the local share check, this attempt reached Tinybird and counted.
 */
export class TinybirdRateLimitedError extends ReadBudgetExceededError {
  constructor(share: ReadShare) {
    super(share, `tinybird refused a ${share} read: HTTP 429, the daily requests are spent`);
    this.name = "TinybirdRateLimitedError";
  }
}

export type TinybirdStoreOptions = {
  apiUrl: string;
  sqlUrl: string;
  datasource: string;
  appendToken: string;
  readToken: string;
  /** Default `TINYBIRD_TIMEOUT_MS`; tests pass a short one. */
  timeoutMs?: number;
};

/** How long one Tinybird call may take before it fails (a write is retried by nobody: dropped). */
export const TINYBIRD_TIMEOUT_MS = 5_000;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_TOO_MANY_REQUESTS = 429;

/**
 * Tinybird: writes go to the Events API (not counted in the daily request limit), reads to the
 * ClickHouse interface (each one counted, so `budget` refuses them past the day's share). Plain
 * `fetch`, so the status code is known and every error is built here: errors carry the operation
 * and the status only, never a body, URL, token or the original error.
 */
export function tinybirdStore(
  options: TinybirdStoreOptions,
  budget: ReadBudget,
  fetchFn: typeof fetch = fetch,
): AnalyticsStore {
  const table = chId(options.datasource);
  const eventsUrl = new URL("/v0/events", options.apiUrl);
  eventsUrl.searchParams.set("name", options.datasource);
  const readAuth = `Basic ${Buffer.from(`:${options.readToken}`).toString("base64")}`;

  const call = async (operation: string, url: URL, init: RequestInit): Promise<Response> => {
    let res: Response;
    try {
      res = await fetchFn(url, {
        ...init,
        // A redirect would be followed silently; none is expected from Tinybird
        redirect: "error",
        signal: AbortSignal.timeout(options.timeoutMs ?? TINYBIRD_TIMEOUT_MS),
      });
    } catch (error: unknown) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      throw new Error(`tinybird ${operation}: ${timedOut ? "timed out" : "request failed"}`);
    }
    if (res.ok) return res;
    // Free the connection; a failed cancel must not replace the status error with its own
    await res.body?.cancel().catch(() => undefined);
    throw new TinybirdHttpError(operation, res.status);
  };

  return {
    name: "tinybird",
    async insert(rows) {
      if (rows.length === 0) return;
      const res = await call("insert", eventsUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.appendToken}`,
          "content-type": "application/x-ndjson",
        },
        body: rows.map((row) => JSON.stringify(toClickHouseRow(row))).join("\n"),
      });
      const answer = await readJson(res, "insert");
      const quarantined = prop(answer, "quarantined_rows");
      const successful = prop(answer, "successful_rows");
      if (
        !isCount(quarantined) ||
        !isCount(successful) ||
        quarantined + successful !== rows.length
      ) {
        throw new Error("tinybird insert: unexpected answer");
      }
      // The Events API answers 2xx even when rows break the schema: they go to quarantine
      if (quarantined > 0) {
        throw new Error(`tinybird insert: ${quarantined} of ${rows.length} rows quarantined`);
      }
    },
    async stats(q, share, client) {
      const { sql, params } = clickhouseStatsQuery(q, table);
      const url = new URL(options.sqlUrl);
      url.searchParams.set("output_format_json_quote_64bit_integers", "0");
      for (const [name, value] of Object.entries(params)) {
        url.searchParams.set(`param_${name}`, formatQueryParam(value));
      }
      // Taken right before the call: Tinybird counts every attempt, failed ones too
      budget.take(share, client);
      let res: Response;
      try {
        res = await call("stats", url, {
          method: "POST",
          headers: { authorization: readAuth, "content-type": "text/plain" },
          body: `${sql} FORMAT JSONEachRow`,
        });
      } catch (error: unknown) {
        if (error instanceof TinybirdHttpError && error.status === HTTP_TOO_MANY_REQUESTS) {
          throw new TinybirdRateLimitedError(share);
        }
        throw error;
      }
      const text = await readText(res, "stats");
      return toStatRows(parseJsonLines(text));
    },
  };
}

/** A non-2xx answer from Tinybird: the status only. */
export class TinybirdHttpError extends Error {
  constructor(
    operation: string,
    readonly status: number,
  ) {
    super(`tinybird ${operation}: HTTP ${status}`);
    this.name = "TinybirdHttpError";
  }
}

/** Tinybird refused the token: a setup bug (wrong or revoked token), not an outage. */
export function isTinybirdAuthFailure(err: unknown): boolean {
  return (
    err instanceof TinybirdHttpError &&
    (err.status === HTTP_UNAUTHORIZED || err.status === HTTP_FORBIDDEN)
  );
}

async function readText(res: Response, operation: string): Promise<string> {
  try {
    return await res.text();
  } catch {
    throw new Error(`tinybird ${operation}: answer not read`);
  }
}

async function readJson(res: Response, operation: string): Promise<unknown> {
  const text = await readText(res, operation);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`tinybird ${operation}: unexpected answer`);
  }
}

function parseJsonLines(text: string): unknown[] {
  try {
    return text
      .split("\n")
      .filter((line) => line.trim())
      .map((line): unknown => JSON.parse(line));
  } catch {
    throw new Error("tinybird stats: unexpected answer");
  }
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function toClickHouseRow(row: AnalyticsRow) {
  return { ...row, ts: toClickHouseDateTime(row.ts) };
}

function prop(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/** Keeps only scalar values: rows come from a database driver as untyped JSON. */
function toStatRows(rows: unknown): StatRow[] {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row && typeof row === "object" ? row : {}).map(([key, value]) => [
        key,
        typeof value === "string" || typeof value === "number" ? value : null,
      ]),
    ),
  );
}

function chId(name: string) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Unsafe ClickHouse identifier: ${name}`);
  }
  return `\`${name}\``;
}
