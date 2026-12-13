import type { FastifyRequest } from "fastify";

/**
 * Metric labels and log fields built from a request. Everything here is bounded: a label per
 * distinct URL, method or user agent would let any client grow the metrics without limit.
 */

/** The route label of a request no route matched (404). */
export const UNMATCHED_ROUTE = "unmatched";
export const MAX_USER_AGENT_LENGTH = 256;

const KNOWN_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const OTHER_METHOD = "OTHER";
const UNKNOWN_USER_AGENT = "unknown";

/** The URL without its query string (queries may carry tokens or personal data). */
export const pathOf = (url: string): string => url.split("?", 1)[0] ?? url;

/** The route pattern (`/api/x/:id`), never the raw URL. */
export const routeLabel = (req: FastifyRequest): string => req.routeOptions.url ?? UNMATCHED_ROUTE;

export const methodLabel = (method: string): string =>
  KNOWN_METHODS.has(method) ? method : OTHER_METHOD;

export const userAgentOf = (userAgent: string | undefined): string =>
  (userAgent ?? UNKNOWN_USER_AGENT).slice(0, MAX_USER_AGENT_LENGTH);
