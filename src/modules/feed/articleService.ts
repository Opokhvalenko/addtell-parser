import type { FastifyInstance } from "fastify";
import {
  isHtmlContentType,
  type SafeFetchOptions,
  type SafeFetchResult,
  safeFetch,
  UnsafeUrlError,
  UpstreamError,
} from "../../utils/safe-fetch.js";
import type { ParsedArticle } from "./articleExtract.js";
import { articlePoolFor } from "./articlePool.js";

export {
  MAIN_CONTAINER_SELECTORS,
  MAX_BASE_HREF_CHARS,
  type ParsedArticle,
} from "./articleExtract.js";

const ARTICLE_ACCEPT = "text/html,application/xhtml+xml";

/**
 * Fetches a story and parses it in the worker thread (`articlePool.ts`), so the parse does not
 * block other requests. A page the parser refuses, like a failed fetch, is a site failure (502).
 */
export async function parseArticleByUrl(
  app: FastifyInstance,
  inputUrl: string,
  /** Tests point the fetch at a local server; the route always uses the defaults. */
  fetchOptions: Omit<SafeFetchOptions, "accept"> = {},
): Promise<ParsedArticle> {
  const startedAt = Date.now();
  // A stored feed link can be anything the feed published
  if (!URL.canParse(inputUrl)) throw new UnsafeUrlError("Invalid URL");

  app.log.info({ url: inputUrl }, "article: fetch start");

  // SSRF guard: the URL comes from the user
  let res: SafeFetchResult;
  try {
    res = await safeFetch(inputUrl, { ...fetchOptions, accept: ARTICLE_ACCEPT });
  } catch (error) {
    if (error instanceof UnsafeUrlError) throw error;
    const errorMessage = error instanceof Error ? error.message : String(error);
    app.log.warn({ url: inputUrl, error: errorMessage }, "article: fetch failed");
    // DNS failure, refused connection, timeout, oversized page: the site, not the caller
    throw new UpstreamError(errorMessage);
  }
  if (res.status < 200 || res.status >= 300) {
    app.log.warn({ url: inputUrl, status: res.status }, "article: upstream status");
    throw new UpstreamError(`Upstream responded ${res.status}`);
  }
  // A PDF or an image parsed as HTML took 30 s on prod and returned binary «text» (ABE-R45)
  if (!isHtmlContentType(res.contentType)) {
    app.log.warn({ url: inputUrl, contentType: res.contentType }, "article: not HTML");
    throw new UpstreamError("Not an HTML page");
  }

  const fetchMs = Date.now() - startedAt;
  const { result, parseMs } = await articlePoolFor(app).extract(res.body, inputUrl);
  if (!result.ok) {
    app.log.warn({ url: inputUrl, ...result.warn.fields }, result.warn.msg);
    throw new UpstreamError(result.message);
  }
  const { article } = result;

  // `ms` includes the wait for the worker; `parseMs` is the parse alone
  const ms = Date.now() - startedAt;
  app.log.info(
    {
      url: inputUrl,
      ms,
      fetchMs,
      parseMs,
      hasTitle: Boolean(article.title),
      htmlLen: article.html.length,
    },
    "article: ok",
  );
  return article;
}
