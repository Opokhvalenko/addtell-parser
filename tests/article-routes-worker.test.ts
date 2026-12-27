import { strict as assert } from "node:assert";
import { get } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  allowLocal,
  appWith,
  LOOPBACK,
  seedItem,
  startSite,
  waitForRequests,
} from "./article-site.js";
import { eventually, withinDeadline } from "./deadline.js";
import { closeTestApp } from "./setup.js";
import { workerThreads } from "./worker-threads.js";

// The article routes and their worker thread: when it starts, that it stops with the app, that
// first opens queue for it, and that a shutdown does not wait for a running parse.

/** `app.close()` gets this long in `src/index.ts` before the process gives up on it. */
const CLOSE_STEP_MS = 4000;
/** A started worker shows in the diagnostic report within this, even on a busy machine. */
const WORKER_START_MS = 5000;
/** Above the default `ARTICLE_MAX_IN_FLIGHT` (8): the pool's queue must follow the config. */
const RAISED_CAP = 12;
/** From the page leaving the site to its parse running: well inside the parse's 0.3 s. */
const HANDOVER_MS = 50;

test("closing the app stops the worker thread its article parses started", async () => {
  const app = await appWith();
  const site = await startSite();
  // Counted after `appWith`: its pino-pretty log thread lives until the process exits
  const before = workerThreads();
  try {
    allowLocal(app);
    const id = await seedItem(app, `${site.origin}/story`);
    const res = await app.inject({ method: "GET", url: `/api/article/${id}` });
    assert.equal(res.statusCode, 200);
    assert.equal(workerThreads(), before + 1, "the story was parsed in a worker thread");
  } finally {
    await site.close();
    await closeTestApp(app);
  }
  assert.equal(workerThreads(), before, "a worker thread is left after close");
});

test("a listening server loads the worker before the first story, which runs on it", async () => {
  const app = await appWith();
  const site = await startSite();
  const before = workerThreads();
  try {
    await app.listen({ port: 0, host: LOOPBACK });
    await eventually(() => workerThreads() > before, WORKER_START_MS, "no worker once listening");
    assert.equal(workerThreads(), before + 1, "more than one worker thread");
    allowLocal(app);
    const id = await seedItem(app, `${site.origin}/story`);
    const res = await app.inject({ method: "GET", url: `/api/article/${id}` });
    assert.equal(res.statusCode, 200);
    assert.equal(workerThreads(), before + 1, "the first story did not run on the started worker");
  } finally {
    await site.close();
    await closeTestApp(app);
  }
  assert.equal(workerThreads(), before, "a worker thread is left after close");
});

test("as many first opens as the cap at once: parsed one after another, all 200", async () => {
  const app = await appWith({ ARTICLE_MAX_IN_FLIGHT: String(RAISED_CAP) });
  const site = await startSite();
  try {
    allowLocal(app);
    const cap = app.config.ARTICLE_MAX_IN_FLIGHT;
    assert.equal(cap, RAISED_CAP);
    const ids = await Promise.all(
      Array.from({ length: cap }, (_, index) => seedItem(app, `${site.origin}/story-${index}`)),
    );
    const replies = await Promise.all(
      ids.map((id) => app.inject({ method: "GET", url: `/api/article/${id}` })),
    );
    assert.deepEqual(
      replies.map((res) => res.statusCode),
      ids.map(() => 200),
    );
  } finally {
    await site.close();
    await closeTestApp(app);
  }
});

test("shutdown of a listening server does not wait for a running parse: it gets 502", async () => {
  // Copied attributes: about 0.3 s of parsing here, under every parse cap
  const names = Array.from({ length: 400 }, (_, index) => String.fromCharCode(0x4e00 + index));
  const slowPage = `<html><body><article><p><a href="/x" ${names.join(" ")}>${"<p>Some text</p>".repeat(480)}</a></article></body></html>`;
  const app = await appWith();
  const site = await startSite((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(slowPage);
  });
  try {
    allowLocal(app);
    const id = await seedItem(app, `${site.origin}/slow`);
    await app.listen({ port: 0, host: LOOPBACK });
    const { port } = app.server.address() as AddressInfo;
    // No keep-alive: an idle kept connection would hold `server.close()` for 72 s
    const status = new Promise<number | Error>((resolve) => {
      const path = `/api/article/${id}`;
      get({ host: LOOPBACK, port, path, agent: false }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }).on("error", resolve);
    });
    // The page is sent; a moment later the warm worker is parsing it, so the close below hits a
    // running parse, not one still on its way to the pool
    await waitForRequests(site, 1);
    await sleep(HANDOVER_MS);
    await withinDeadline(closeTestApp(app), CLOSE_STEP_MS, "app.close()");
    assert.equal(await withinDeadline(status, CLOSE_STEP_MS, "the reply"), 502);
  } finally {
    await site.close();
    await closeTestApp(app);
  }
});
