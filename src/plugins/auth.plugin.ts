import fp from "fastify-plugin";
import authRoutes from "../modules/auth/routes.js";
import { ensureTtlIndex, REFRESH_TOKEN_TTL } from "../utils/mongo-ttl.js";

export default fp(
  async (app) => {
    // One mount: a second copy of the routes would also get its own login limits, doubling the
    // attempts anyone can make on an account
    await app.register(authRoutes, { prefix: "/api/auth" });

    app.addHook("onReady", async () => {
      try {
        await ensureTtlIndex(app.prisma, REFRESH_TOKEN_TTL);
      } catch (err) {
        app.log.error({ err }, "auth: could not ensure the refresh token TTL index");
      }
    });
  },
  { name: "auth-routes", dependencies: ["jwt"] },
);
