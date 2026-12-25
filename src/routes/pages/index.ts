import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import {
  formThemeFrom,
  renderCreateLineItem,
} from "../../modules/adserver/ssr/pages/create-lineitem.js";
import "@fastify/jwt";
import { errorResponses, noContent } from "../../utils/api-docs.js";

type JwtUser = { id: string; email: string };

const pagesRoutes: FastifyPluginAsync = async (app) => {
  const CLIENT_ORIGIN = app.config.APP_ORIGIN || "http://localhost:5173";

  const redirectToLogin = (req: FastifyRequest, reply: FastifyReply) => {
    const clean = (req.raw.url ?? req.url).split("?")[0] || "/";
    const next = encodeURIComponent(clean);

    reply.redirect(`${CLIENT_ORIGIN}/login?next=${next}`, 302);
  };

  async function ensureAuth(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    if (await app.verifyAccess(req)) return true;
    redirectToLogin(req, reply);
    return false;
  }

  const renderCreate = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!(await ensureAuth(req, reply))) return;
    const email = (req.user as JwtUser | undefined)?.email ?? "";
    const query = req.query as { theme?: unknown } | undefined;
    const html = renderCreateLineItem({
      user: { email },
      maxImageBytes: app.config.MAX_CREATIVE_IMAGE_BYTES,
      maxCpm: app.config.MAX_LINE_ITEM_CPM,
      frequencyWindowHours: app.config.FREQUENCY_WINDOW_HOURS,
      // Every form submit creates a creative too, so the lower cap is the one users hit
      adLimit: Math.min(app.config.MAX_LINE_ITEMS_PER_USER, app.config.MAX_CREATIVES_PER_USER),
      theme: formThemeFrom(query?.theme),
      nonce: reply.cspNonce,
    });
    reply.header("cache-control", "no-store").type("text/html").send(html);
  };

  app.get(
    "/create-lineitem",
    {
      config: { public: true },
      schema: {
        tags: ["adserver"],
        summary: "The «Create ad» form page (HTML)",
        response: {
          200: {
            description: "The form page",
            content: { "text/html": { schema: { type: "string" } } },
          },
          302: noContent("Not signed in: redirect to the site's login page"),
          ...errorResponses(429),
        },
      },
    },
    renderCreate,
  );
};

export default pagesRoutes;
