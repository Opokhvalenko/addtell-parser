import { promises as fs } from "node:fs";
import * as path from "node:path";
import schedule from "@fastify/schedule";
import fp from "fastify-plugin";
import { AsyncTask, CronJob } from "toad-scheduler";
import { normalizeError } from "../utils/errors.js";
import { withRetry } from "../utils/retry.js";

const FEEDS_URL_RETRIES = 2;
const FEEDS_URL_RETRY_MIN_TIMEOUT_MS = 300;

export default fp(
  async (app) => {
    const cronEnabled = String(app.config.CRON_ENABLE).toLowerCase() !== "false";
    if (!cronEnabled) {
      app.log.info("[feeds] scheduler disabled via CRON_ENABLE=false");
      return;
    }
    await app.register(schedule);
    const OUT = path.resolve(process.cwd(), app.config.FEEDS_OUT);
    const FEEDS_URL = app.config.FEEDS_URL || "";

    /** Legacy: copies the operator's `FEEDS_URL` JSON to a public file (nothing reads the DB from it). */
    async function copyFeedsUrl(): Promise<void> {
      const data: unknown = await withRetry(
        async () => {
          const res = await fetch(FEEDS_URL, { redirect: "follow" });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json();
        },
        FEEDS_URL_RETRIES,
        FEEDS_URL_RETRY_MIN_TIMEOUT_MS,
      );
      await fs.mkdir(path.dirname(OUT), { recursive: true });
      await fs.writeFile(OUT, JSON.stringify(data, null, 2));
      app.log.info({ out: OUT }, "[feeds] written from FEEDS_URL");
    }

    async function jobBody(): Promise<void> {
      const results = await app.feedRefresher.refreshAll();
      const failed = results.filter((result) => !result.ok).length;
      app.log.info({ feeds: results.length, failed }, "[feeds] refresh done");
      if (FEEDS_URL) await copyFeedsUrl();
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
