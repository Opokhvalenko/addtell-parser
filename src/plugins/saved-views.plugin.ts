import fp from "fastify-plugin";
import { ensureSavedViewIndex } from "../modules/saved-views/index-spec.js";
import savedViewsRoutes from "../modules/saved-views/routes.js";

export default fp(
  async (app) => {
    await app.register(savedViewsRoutes, { prefix: "/api/analytics" });

    app.addHook("onReady", async () => {
      await ensureSavedViewIndex(app.prisma, app.log);
    });
  },
  { name: "saved-views" },
);
