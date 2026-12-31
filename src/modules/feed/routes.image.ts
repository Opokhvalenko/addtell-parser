import type { FastifyPluginAsync } from "fastify";
import { described, errorResponses } from "../../utils/api-docs.js";
import { findServedImage } from "./feedService.js";
import { allowedFeedUrls } from "./sources.js";
import { toStoryImageUrl } from "./storyImage.js";

const IMAGE_PATH = "/api/feed-images/";
/** A story id as `/api/feed` writes it: lower case only. */
const STORY_ID = /^[0-9a-f]{24}$/;
const FOUND = 302;
/**
 * Redirects a minute per client address. The site's image service asks for each picture in a few
 * sizes and formats, from few addresses: every picture of the feed at once is about 100 requests.
 */
const PICTURES_PER_MINUTE = 300;

type ImageParams = { id: string };

/**
 * The picture of a served story, as a redirect to where it is. The site resizes pictures through
 * this one address instead of trusting every news site. The server never requests the picture, and
 * the caller names a story, never an address. The cache header is set in
 * security-headers.plugin.ts.
 */
const imageRoutes: FastifyPluginAsync = async (app) => {
  const allowedFeeds = allowedFeedUrls(app.config);

  app.get<{ Params: ImageParams }>(
    "/feed-images/:id",
    {
      config: { public: true, rateLimit: { max: PICTURES_PER_MINUTE } },
      // A HEAD route would have a rate-limit counter of its own
      exposeHeadRoute: false,
      schema: {
        tags: ["feed"],
        summary: "Redirect to the picture of a feed item, by the item's id",
        params: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        response: {
          302: described("The picture's address, the same as `image` in the feed"),
          ...errorResponses(404, 429),
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      // The address as sent, not as decoded: with `?x=1` or `%36` one picture would have endless
      // addresses, each one resized and paid for again
      const isExact = STORY_ID.test(id) && req.url === `${IMAGE_PATH}${id}`;
      const image = isExact ? await findServedImage(app, allowedFeeds, id) : null;
      const address = toStoryImageUrl(image);
      if (!address) throw app.httpErrors.notFound("Picture not found");
      return reply.redirect(address, FOUND);
    },
  );
};

export default imageRoutes;
