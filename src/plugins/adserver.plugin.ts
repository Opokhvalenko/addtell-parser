import fp from "fastify-plugin";
import imageRoutes from "../modules/adserver/image-routes.js";
import previewRoutes from "../modules/adserver/preview-routes.js";
import adserverRoutes from "../modules/adserver/routes.js";
import { ensureTtlIndexAtStart, FREQUENCY_COUNTER_TTL } from "../utils/mongo-ttl.js";

export default fp(
  async (app) => {
    await app.register(adserverRoutes, { prefix: "/api" });
    await app.register(imageRoutes, { prefix: "/api" });
    await app.register(previewRoutes, { prefix: "/api" });

    ensureTtlIndexAtStart(app, FREQUENCY_COUNTER_TTL);
    app.log.info("AdServer plugin registered");
  },
  {
    name: "adserver",
    // The multipart parser must exist before the form route is registered (otherwise 415)
    dependencies: ["multipart"],
  },
);
