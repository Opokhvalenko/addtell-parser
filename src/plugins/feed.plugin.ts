import fp from "fastify-plugin";
import { createFeedRefresher } from "../modules/feed/feedRefresh.js";
import feedRoutes from "../modules/feed/routes.js";

export default fp(
  async (app) => {
    app.log.info("Registering feed plugin");
    // One refresher per app: the cron job and the stale-read check share its single-flight guard
    app.decorate("feedRefresher", createFeedRefresher(app));
    // Fetch options for article pages. Production never changes them, so `{}` keeps the strict
    // address policy; tests widen it to reach a local server
    app.decorate("articleFetchOptions", {});
    // A background refresh may still be writing; Prisma disconnects in its own onClose hook
    app.addHook("onClose", async () => {
      await app.feedRefresher.idle();
    });
    await app.register(feedRoutes, { prefix: "/api" });
    app.log.info("Feed plugin registered");
  },
  {
    name: "feed",
    dependencies: ["prisma"],
  },
);
