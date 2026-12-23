import type { Static, TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { hasLoneSurrogate } from "../../../utils/unicode.js";

/** A client mistake: the error handler answers 400 with this message. */
export function badRequest(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400 });
}

/** The form's comma-separated sizes field; 10 sizes of "99999x99999" fit well within it. */
export const MAX_SIZES_FIELD_LENGTH = 200;

/** "300x250, 728X90" → ["300x250", "728x90"]; each value is checked by the line item schema. */
export function parseSizesList(input: string): string[] {
  if (input.length > MAX_SIZES_FIELD_LENGTH) {
    throw badRequest(`sizes must be at most ${MAX_SIZES_FIELD_LENGTH} characters`);
  }
  return normalizeSizes(input.split(","));
}

/** Trimmed, lower case, without blanks and repeats. */
export function normalizeSizes(sizes: readonly string[]): string[] {
  return [...new Set(sizes.map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

export function normalizeGeo(list: readonly string[] | string | undefined): string[] {
  let raw: readonly string[] = [];
  if (typeof list === "string") raw = list.split(",");
  else if (list) raw = list;
  return raw.map((code) => code.trim().toUpperCase()).filter(Boolean);
}

export function validateCpm(min?: number, max?: number): void {
  if (typeof min === "number" && typeof max === "number" && max < min) {
    throw badRequest("maxCpm must be ≥ minCpm");
  }
}

/** The free-text fields of a line item that end up in the database. */
type LineItemText = {
  name: string;
  geo?: readonly string[] | undefined;
  html?: string | undefined;
};

/**
 * 400 for half of a surrogate pair on its own: the schema lets it through (a JSON body can send
 * `\udc00`, a form part can declare `charset=utf-16le`), but Prisma refuses it, which is a 500.
 */
export function validateText(input: LineItemText): void {
  if (hasLoneSurrogate(input.name)) throw badRequest(invalidTextMessage("name"));
  if (input.geo?.some(hasLoneSurrogate)) throw badRequest(invalidTextMessage("geo"));
  if (input.html !== undefined && hasLoneSurrogate(input.html)) {
    throw badRequest(invalidTextMessage("html"));
  }
}

function invalidTextMessage(field: keyof LineItemText): string {
  return `${field} must be valid Unicode text`;
}

/**
 * A number field of the form: empty means "not set"; text that is not a number stays text, so
 * the schema rejects it instead of the field being silently dropped.
 */
export function formNumber(value: string | undefined): number | string | undefined {
  const text = value?.trim() ?? "";
  if (text === "") return undefined;
  const parsed = Number(text);
  if (Number.isNaN(parsed)) return text;
  return parsed;
}

/** Checks a value built by hand (the multipart form) against a TypeBox schema; 400 on the first error. */
export function assertMatches<T extends TSchema>(
  schema: T,
  value: unknown,
): asserts value is Static<T> {
  const error = Value.Errors(schema, value).First();
  if (!error) return;
  const field = error.path.replace(/^\//, "").replace(/\//g, ".");
  if (!field) throw badRequest(error.message);
  throw badRequest(`${field}: ${error.message}`);
}
