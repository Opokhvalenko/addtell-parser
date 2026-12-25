import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { errorResponses, noContent } from "../../utils/api-docs.js";
import { SavedView, SavedViewBody, SavedViewList, SavedViewParams } from "./schemas.js";
import { createSavedView, deleteSavedView, listSavedViews, updateSavedView } from "./service.js";

const TAGS = ["analytics"];
const WRITE_WINDOW = "1 minute";
const NOT_FOUND = "Saved view not found";
const CREATED = 201;
const NO_CONTENT = 204;

/** Saved views (spec 32 «slice templates»): every route needs a session (no `public`). */
const routes: FastifyPluginAsync = async (app) => {
  // Writes go to the database: the same per-address limit as ad creations. The limiter counts
  // each route on its own, so POST, PUT and DELETE each get this many per minute.
  const writeLimit = { max: app.config.AD_CREATE_RATE_LIMIT_MAX, timeWindow: WRITE_WINDOW };
  const userOf = (req: FastifyRequest) => req.user.id;

  app.get(
    "/saved-views",
    {
      schema: {
        tags: TAGS,
        summary: "The signed-in user's saved stats views, oldest first",
        response: { 200: SavedViewList, ...errorResponses(401, 429) },
      },
    },
    async (req) => ({ items: await listSavedViews(app, userOf(req)) }),
  );

  app.post<{ Body: SavedViewBody }>(
    "/saved-views",
    {
      schema: {
        tags: TAGS,
        summary: "Save a stats view (name unique per user, case ignored)",
        body: SavedViewBody,
        response: { [CREATED]: SavedView, ...errorResponses(400, 401, 409, 429) },
      },
      config: { rateLimit: writeLimit },
    },
    async (req, reply) => {
      const view = await createSavedView(app, userOf(req), req.body);
      return reply.code(CREATED).send(view);
    },
  );

  app.put<{ Params: SavedViewParams; Body: SavedViewBody }>(
    "/saved-views/:id",
    {
      schema: {
        tags: TAGS,
        summary: "Replace a saved stats view",
        params: SavedViewParams,
        body: SavedViewBody,
        response: { 200: SavedView, ...errorResponses(400, 401, 404, 409, 429) },
      },
      config: { rateLimit: writeLimit },
    },
    async (req) => {
      const view = await updateSavedView(app, userOf(req), req.params.id, req.body);
      if (!view) throw app.httpErrors.notFound(NOT_FOUND);
      return view;
    },
  );

  app.delete<{ Params: SavedViewParams }>(
    "/saved-views/:id",
    {
      schema: {
        tags: TAGS,
        summary: "Delete a saved stats view",
        params: SavedViewParams,
        response: { [NO_CONTENT]: noContent("Deleted"), ...errorResponses(400, 401, 404, 429) },
      },
      config: { rateLimit: writeLimit },
    },
    async (req, reply) => {
      if (!(await deleteSavedView(app, userOf(req), req.params.id))) {
        throw app.httpErrors.notFound(NOT_FOUND);
      }
      return reply.code(NO_CONTENT).send();
    },
  );
};

export default routes;
