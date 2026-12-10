import fp from "fastify-plugin";
import authRoutes from "../modules/auth/routes.js";
import { ensureTtlIndex } from "../utils/mongo-ttl.js";

/** MongoDB removes a refresh token this long after it expires (the TTL monitor runs every 60 s). */
const EXPIRED_TOKEN_GRACE_SECONDS = 1;

export default fp(
  async (app) => {
    // One mount: a second copy of the routes would also get its own login limits, doubling the
    // attempts anyone can make on an account
    await app.register(authRoutes, { prefix: "/api/auth" });

    // Expired refresh tokens were only removed when the same user signed in again; accounts that
    // never return kept theirs for good
    app.addHook("onReady", async () => {
      try {
        await ensureTtlIndex(app, "RefreshToken", "expiresAt", EXPIRED_TOKEN_GRACE_SECONDS);
      } catch (err) {
        app.log.error({ err }, "auth: could not ensure the refresh token TTL index");
      }
    });
  },
  { name: "auth-routes", dependencies: ["jwt"] },
);
