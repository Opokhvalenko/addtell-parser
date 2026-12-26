/**
 * The most characters the link and image URLs of one article may add up to. Each URL is written
 * into the output in full, so many long links grow the article HTML without bound;
 * real stories measured 26.12 had at most 6 425.
 */
export const MAX_ARTICLE_URL_CHARS = 1_000_000;

/** Thrown while sanitizing once an article's URLs pass `MAX_ARTICLE_URL_CHARS`. */
export class UrlBudgetError extends Error {}

/** How many URL characters one article has written so far. */
export type UrlBudget = { urlChars: number };

/** Counts `url` into `budget` and returns it; past `MAX_ARTICLE_URL_CHARS`, throws. */
export function counted(budget: UrlBudget, url: string): string {
  budget.urlChars += url.length;
  if (budget.urlChars > MAX_ARTICLE_URL_CHARS) throw new UrlBudgetError();
  return url;
}
