import { createLoadCache, type LoadCache } from "../analytics/load-cache.js";
import type { ParsedArticle } from "./articleService.js";

/** Stories kept at once; the oldest one stored goes first. */
export const ARTICLE_CACHE_MAX_KEYS = 20;
/**
 * Characters of a kept story, all fields together, about 1 MB as strings. A 2 MB page can parse
 * into more than that (`&` becomes `&amp;`, links become absolute, any field can hold the whole
 * page text), so bigger ones are served, not kept.
 */
export const ARTICLE_CACHE_MAX_CHARS = 500_000;

export function fitsArticleCache(article: ParsedArticle): boolean {
  let chars = 0;
  for (const value of Object.values(article)) chars += value?.length ?? 0;
  return chars <= ARTICLE_CACHE_MAX_CHARS;
}

/**
 * Parsed articles by stored link. Parsing is synchronous and blocks every other request (on
 * the free instance a story takes up to 2 s), and a story is the same for every reader, so it
 * is parsed once per `ttlMs` and once for readers who open it at the same time. A failed site
 * is not kept: the next reader tries again.
 */
export function createArticleCache(ttlMs: number): LoadCache<ParsedArticle> {
  return createLoadCache<ParsedArticle>({
    ttlMs,
    failureTtlMs: 0,
    maxKeys: ARTICLE_CACHE_MAX_KEYS,
    keepValue: fitsArticleCache,
  });
}
