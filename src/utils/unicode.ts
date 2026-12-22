const LONE_SURROGATE_SOURCE =
  "[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|(?<![\\uD800-\\uDBFF])[\\uDC00-\\uDFFF]";

/**
 * A UTF-16 surrogate without its pair: not valid text, and not storable as UTF-8 (Prisma refuses
 * it). Global, for `replace`; use `hasLoneSurrogate` to test a string.
 */
export const LONE_SURROGATE = new RegExp(LONE_SURROGATE_SOURCE, "g");

/** Without the `g` flag: `test` keeps no `lastIndex`, so one call cannot affect the next. */
const ANY_LONE_SURROGATE = new RegExp(LONE_SURROGATE_SOURCE);

/** True when the string holds half of a surrogate pair on its own (a JSON body can send `\udc00`). */
export function hasLoneSurrogate(value: string): boolean {
  return ANY_LONE_SURROGATE.test(value);
}
