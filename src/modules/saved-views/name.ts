/** Longest name in code points, counted after trim and NFC. */
export const MAX_SAVED_VIEW_NAME = 60;

/**
 * Control, format (zero-width, bidi overrides), lone surrogate halves (no character at all; a
 * JSON body can carry them as `\ud800`), private-use, line/paragraph separators, and the blank
 * "letters" and "symbols" that draw nothing (Hangul fillers, braille blank).
 */
const FORBIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}\u115F\u1160\u3164\uFFA0\u2800]/u;
/** Every kind of space (no-break, ideographic, thin…): one plain space in the unique key. */
const SPACES = /\p{Zs}/gu;
/** A letter, digit, punctuation mark or symbol (emoji included). */
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;

export const NAME_MESSAGES = {
  forbidden: "Name must not contain control or invisible formatting characters",
  blank: "Name must contain at least one visible character",
  length: `Name must be 1–${MAX_SAVED_VIEW_NAME} characters`,
} as const;

export type NormalizedName =
  | { ok: true; name: string; nameKey: string }
  | { ok: false; message: string };

/** Unique per user: two names that differ only in case or in the kind of space are one name. */
export function nameKeyOf(name: string): string {
  return name.replace(SPACES, " ").toLowerCase().normalize("NFC");
}

/**
 * The stored name and its unique key. The length is checked after every transform: NFC can
 * make a name longer (U+0958 becomes two code points).
 */
export function normalizeName(raw: string): NormalizedName {
  const name = raw.trim().normalize("NFC");
  if (FORBIDDEN.test(name)) return { ok: false, message: NAME_MESSAGES.forbidden };
  if (!VISIBLE.test(name)) return { ok: false, message: NAME_MESSAGES.blank };
  const length = [...name].length;
  if (length < 1 || length > MAX_SAVED_VIEW_NAME) {
    return { ok: false, message: NAME_MESSAGES.length };
  }
  return { ok: true, name, nameKey: nameKeyOf(name) };
}
