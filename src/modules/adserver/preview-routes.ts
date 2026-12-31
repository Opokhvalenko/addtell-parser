import type { FastifyPluginAsync } from "fastify";
import { errorResponses } from "../../utils/api-docs.js";
import { AdPreview, LINE_ITEM_NOT_FOUND } from "./schemas.js";
import { ownAdPreview } from "./service/preview.js";

/**
 * Previews a minute per client address. The My ads page asks for one per HTML ad, up to 20 at
 * once: on the default counter a few openings of the page would block the list and the feed.
 */
const PREVIEWS_PER_MINUTE = 120;

type PreviewParams = { id: string };

/** An owner looks at their own HTML ad. The session check answers 401 before this route runs. */
const previewRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Params: PreviewParams }>(
    "/adserver/line-items/:id/preview",
    {
      // A HEAD route would have a rate-limit counter of its own
      exposeHeadRoute: false,
      config: { rateLimit: { max: PREVIEWS_PER_MINUTE } },
      schema: {
        summary: "Markup and size of an own HTML ad; looking is not counted",
        tags: ["adserver"],
        // No length rule: it would answer a long malformed id with 400 instead of the one 404
        params: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        response: { 200: AdPreview, ...errorResponses(401, 404, 429) },
      },
    },
    async (req) => {
      const { id: ownerId } = req.user as { id: string };
      const preview = await ownAdPreview(app, ownerId, req.params.id);
      if (!preview) throw app.httpErrors.notFound(LINE_ITEM_NOT_FOUND);
      return preview;
    },
  );
};

export default previewRoutes;
