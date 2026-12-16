import fp from "fastify-plugin";
import { createFeedRefresher } from "../modules/feed/feedRefresh.js";
import { lookupStoryImages } from "../modules/feed/imageLookup.js";
import feedRoutes from "../modules/feed/routes.js";

export default fp(
  async (app) => {
    app.log.info("Registering feed plugin");
    // One refresher per app: the cron job and the stale-read check share its single-flight guard
    app.decorate(
      "feedRefresher",
      createFeedRefresher(app, {
        lookupImages: (url, ctx) => lookupStoryImages(app, url, ctx),
      }),
    );
    // Fetch options for article pages. Production never changes them, so `{}` keeps the strict
    // address policy; tests widen it to reach a local server
    app.decorate("articleFetchOptions", {});
    // A background refresh or image lookup may still be writing; Prisma disconnects in its own
    // onClose hook. `close()` first, so lookups stop before their next fetch or write
    app.addHook("onClose", async () => {
      app.feedRefresher.close();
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
