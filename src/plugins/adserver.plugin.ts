import fp from "fastify-plugin";
import imageRoutes from "../modules/adserver/image-routes.js";
import adserverRoutes from "../modules/adserver/routes.js";
import { ensureTtlIndex, FREQUENCY_COUNTER_TTL } from "../utils/mongo-ttl.js";

export default fp(
  async (app) => {
    await app.register(adserverRoutes, { prefix: "/api" });
    await app.register(imageRoutes, { prefix: "/api" });

    app.addHook("onReady", async () => {
      try {
        await ensureTtlIndex(app.prisma, FREQUENCY_COUNTER_TTL);
      } catch (err) {
        app.log.error({ err }, "adserver: could not ensure the frequency counter TTL index");
      }
    });
    app.log.info("AdServer plugin registered");
  },
  {
    name: "adserver",
    // The multipart parser must exist before the form route is registered (otherwise 415)
    dependencies: ["multipart"],
  },
);
