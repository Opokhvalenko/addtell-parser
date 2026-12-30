import { type TSchema, Type } from "@sinclair/typebox";

/** What each documented error code means for a caller. 500 is never listed. */
const ERROR_DESCRIPTIONS = {
  400: "Invalid request",
  401: "Not signed in, or the session has expired",
  403: "Refused: a page of another site sent the request",
  404: "Not found",
  409: "Conflict",
  413: "Request body too large",
  429: "Too many requests; try again later",
  502: "The upstream site did not answer usefully",
  503: "Busy or unavailable; try again later",
} as const;

export type ErrorCode = keyof typeof ERROR_DESCRIPTIONS;

/**
 * The body of every error reply (error-handling.plugin.ts, also the rate limiter's 429). As a
 * response schema it also serialises the reply: both keys are always there, so nothing is lost.
 */
const errorBody = (description: string) =>
  Type.Object({ error: Type.String(), statusCode: Type.Integer() }, { description });

/** Response entries for the error codes a route can really return. */
export function errorResponses(...codes: readonly ErrorCode[]): Record<number, TSchema> {
  return Object.fromEntries(codes.map((code) => [code, errorBody(ERROR_DESCRIPTIONS[code])]));
}

/**
 * A documented response whose body is sent unchanged: an entry with only a description has no
 * schema to filter the body with (a partial object schema would drop the fields it omits).
 */
export const described = (description: string) => ({ description });

/** A reply without a body (204). */
export const noContent = (description: string) => ({ type: "null", description });
