import schedule from "@fastify/schedule";
import fp from "fastify-plugin";
import { AsyncTask, CronJob } from "toad-scheduler";
import { normalizeError } from "../utils/errors.js";

export default fp(
  async (app) => {
    const cronEnabled = String(app.config.CRON_ENABLE).toLowerCase() !== "false";
    if (!cronEnabled) {
      app.log.info("[feeds] scheduler disabled via CRON_ENABLE=false");
      return;
    }
    await app.register(schedule);

    async function jobBody(): Promise<void> {
      const results = await app.feedRefresher.refreshAll();
      const failed = results.filter((result) => !result.ok).length;
      app.log.info({ feeds: results.length, failed }, "[feeds] refresh done");
    }

    function logFailure(stage: string) {
      return (error: unknown) => {
        app.log.error({ err: normalizeError(error).message }, `[feeds] ${stage} failed`);
      };
    }

    const task = new AsyncTask("feeds-refresh", jobBody, logFailure("job"));
    const job = new CronJob(
      { cronExpression: app.config.CRON_FEEDS_SCHEDULE, timezone: app.config.CRON_TZ },
      task,
      { preventOverrun: true },
    );
    app.scheduler.addCronJob(job);

    // First run after boot, not awaited: a slow feed source must not delay `ready`
    // (and with it the first response after a cold start)
    app.addHook("onReady", (done) => {
      jobBody().catch(logFailure("initial run"));
      done();
    });
  },
  { name: "feed-schedule", dependencies: ["feed"] },
);
