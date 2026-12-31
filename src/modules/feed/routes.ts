import type { FeedItem } from "@prisma/client";
import type { FastifyPluginAsync } from "fastify";

import { errorResponses } from "../../utils/api-docs.js";
import { normalizeError } from "../../utils/errors.js";
import { UpstreamError } from "../../utils/safe-fetch.js";
import { forceFeed, getOrParseFeed, isSynced, type StoredFeed } from "./feedService.js";
import articleRoutes from "./routes.article.js";
import imageRoutes from "./routes.image.js";
import {
  type FeedItemResponse,
  type FeedQuery,
  FeedQuerySchema,
  type FeedResponse,
  FeedResponseSchema,
} from "./schemas.js";
import { allowedFeedUrls } from "./sources.js";
import { toStoryImageUrl } from "./storyImage.js";

/** API shape of a stored item: ISO 8601 dates (`String(date)` gave "Sun Oct 05 2025 ..."). */
export function toFeedItemResponse(item: FeedItem): FeedItemResponse {
  const out: FeedItemResponse = {
    id: item.id,
    feedId: item.feedId,
    title: item.title ?? "",
    link: item.link,
    createdAt: item.createdAt.toISOString(),
    // Checked again on the way out: a stored value edited by hand or by old code is served
    // as null. No base, so a relative value is refused
    image: toStoryImageUrl(item.image),
  };
  if (item.pubDate) out.pubDate = item.pubDate.toISOString();
  if (item.guid) out.guid = item.guid;
  if (item.content) out.content = item.content;
  return out;
}

function toFeedResponse(url: string, feed: StoredFeed): FeedResponse {
  const body: FeedResponse = { url, items: feed.items.map(toFeedItemResponse) };
  if (feed.title) body.title = feed.title;
  if (isSynced(feed)) body.updatedAt = feed.updatedAt.toISOString();
  return body;
}

const feedRoutes: FastifyPluginAsync = async (app) => {
  app.register(articleRoutes);
  app.register(imageRoutes);
  const allowedFeeds = allowedFeedUrls(app.config);

  app.get<{ Querystring: FeedQuery; Reply: FeedResponse }>(
    "/feed",
    {
      config: { public: true },
      schema: {
        tags: ["feed"],
        summary:
          "The stored items of a configured news feed (the default one if no url); force=1 collects it now",
        querystring: FeedQuerySchema,
        response: { 200: FeedResponseSchema, ...errorResponses(400, 429, 502) },
      },
    },
    async (req, _reply) => {
      const requested = req.query.url;
      if (requested && !allowedFeeds.has(requested)) {
        throw app.httpErrors.badRequest("Feed URL is not in the list of configured sources");
      }
      const url = requested ?? app.config.DEFAULT_FEED_URL;
      if (!url) {
        throw new Error("DEFAULT_FEED_URL is not set");
      }

      try {
        const forced = req.query.force !== undefined;
        const feed = forced ? await forceFeed(app, url) : await getOrParseFeed(app, url);
        // Stored items now; a stale feed is refreshed in the background for the next reader. Not
        // after a forced read: it would fetch a source that has just failed again
        if (!forced) app.feedRefresher.refreshIfStale(feed.updatedAt);
        return toFeedResponse(url, feed);
      } catch (e: unknown) {
        const err = normalizeError(e);
        app.log.error({ url, errName: err.name, errMsg: err.message }, "GET /feed: failed");
        // The source is down and nothing is cached: a gateway error, not a bug of this server
        if (e instanceof UpstreamError) throw app.httpErrors.badGateway(err.message);
        throw new Error("Failed to fetch feed");
      }
    },
  );
};

export default feedRoutes;
