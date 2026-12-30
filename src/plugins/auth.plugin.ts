import fp from "fastify-plugin";
import authRoutes from "../modules/auth/routes.js";
import { ensureTtlIndexAtStart, REFRESH_TOKEN_TTL } from "../utils/mongo-ttl.js";

export default fp(
  async (app) => {
    // One mount: a second copy of the routes would also get its own login limits, doubling the
    // attempts anyone can make on an account
    await app.register(authRoutes, { prefix: "/api/auth" });

    ensureTtlIndexAtStart(app, REFRESH_TOKEN_TTL);
  },
  { name: "auth-routes", dependencies: ["jwt"] },
);
