import type { FastifyPluginAsync } from "fastify";
import { articleRateLimit } from "../../plugins/rate-limit.plugin.js";
import { described, errorResponses } from "../../utils/api-docs.js";
import { UnsafeUrlError, UpstreamError } from "../../utils/safe-fetch.js";
import { createArticleCache } from "./articleCache.js";
import { closeArticlePool, warmArticlePool } from "./articlePool.js";
import { type ParsedArticle, parseArticleByUrl } from "./articleService.js";
import { findServedItem, findServedItemByUrl, type ServedItem } from "./feedService.js";
import { type ArticleParams, ArticleParamsSchema, ArticleQuerySchema } from "./schemas.js";
import { allowedFeedUrls } from "./sources.js";

const NOT_SERVED = "Not a feed article";
const BUSY = "Too many articles are loading, try again shortly";
const TAGS = ["feed"];
// The body is sent unchanged: a schema would have to list every optional field
const ARTICLE = described(
  "The cleaned article: url, html and content; canonicalUrl, title, siteName, description, author and publishedAt when found",
);

/**
 * Article pages. The server only fetches links that its own feed sync stored from configured
 * sources, never a URL the caller makes up, so the routes cannot be used as a fetch proxy.
 */
const routes: FastifyPluginAsync = async (app) => {
  app.log.info("Registering article routes");
  const allowedFeeds = allowedFeedUrls(app.config);
  // Article loads in progress on this server (fetching, waiting for the worker or parsing): each
  // may take seconds and megabytes, and the per-client limit does not bound the total
  let inFlight = 0;
  const articles = createArticleCache(app.config.ARTICLE_CACHE_MS);
  // Before the server waits for its requests: a running parse ends with 502 instead of holding
  // the shutdown (`onClose` runs after that wait)
  app.addHook("preClose", () => closeArticlePool(app));
  // Only a listening server: `inject` in tests does not start a worker for every app
  app.addHook("onListen", () => warmArticlePool(app));

  async function parseCounted(link: string): Promise<ParsedArticle> {
    if (inFlight >= app.config.ARTICLE_MAX_IN_FLIGHT) throw app.httpErrors.serviceUnavailable(BUSY);
    inFlight += 1;
    try {
      return await parseArticleByUrl(app, link, app.articleFetchOptions);
    } catch (error) {
      if (error instanceof UnsafeUrlError) throw app.httpErrors.badRequest(error.message);
      // The site failed, not the caller; its own error (hostnames, statuses) stays in the log
      if (error instanceof UpstreamError) throw app.httpErrors.badGateway(error.message);
      throw error;
    } finally {
      inFlight -= 1;
    }
  }

  // The served check runs first on every read, so a kept article of an expired item is not served
  async function fetchServed(item: ServedItem | null): Promise<ParsedArticle> {
    if (!item) throw app.httpErrors.notFound(NOT_SERVED);
    return articles.get(item.link, () => parseCounted(item.link));
  }

  app.get(
    "/article/:id",
    {
      // Guests read articles too; HEAD would start the same fetch, so it is not exposed
      config: { public: true, rateLimit: articleRateLimit(app) },
      exposeHeadRoute: false,
      schema: {
        tags: TAGS,
        summary: "An article of the feed, by its feed item id",
        params: ArticleParamsSchema,
        response: { 200: ARTICLE, ...errorResponses(400, 404, 429, 502, 503) },
      },
    },
    async (req) => {
      const { id } = req.params as ArticleParams;
      return fetchServed(await findServedItem(app, allowedFeeds, id));
    },
  );

  app.get(
    "/article",
    // Signed-in users only, and only for a link the feed serves. Kept until the site has moved
    // to `/article/:id`, then removed. Same limits as the new route
    {
      config: { rateLimit: articleRateLimit(app) },
      exposeHeadRoute: false,
      schema: {
        tags: TAGS,
        summary: "An article of the feed, by its link (old route, signed-in users only)",
        querystring: ArticleQuerySchema,
        response: { 200: ARTICLE, ...errorResponses(400, 401, 404, 429, 502, 503) },
      },
    },
    async (req) => {
      const { url } = req.query as { url: string };
      return fetchServed(await findServedItemByUrl(app, allowedFeeds, url));
    },
  );
  app.log.info("Article routes registered");
};

export default routes;
