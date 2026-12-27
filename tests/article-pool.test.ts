import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { after, before, beforeEach, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import Fastify, { type FastifyInstance } from "fastify";
import {
  ARTICLE_PARSE_TIMEOUT_MS,
  ARTICLE_WORKER_HEAP_MB,
  type ArticlePool,
  createArticlePool,
} from "../src/modules/feed/articlePool.js";
import { parseArticleByUrl } from "../src/modules/feed/articleService.js";
import { UpstreamError } from "../src/utils/safe-fetch.js";
import { eventually, withinDeadline } from "./deadline.js";
import { workerThreads } from "./worker-threads.js";

// The article worker thread: the parse no longer blocks the main thread, and a worker
// that dies, hangs or cannot start fails only its own parse. The parser's output is pinned by
// the other article tests, which run through the worker unchanged.

const LOOPBACK = "127.0.0.1";
const PAGE_URL = "https://example.com/story";
const STUB = new URL("./fixtures/article-worker-stub.ts", import.meta.url);
const REAL = new URL("../src/modules/feed/articleWorker.ts", import.meta.url);
/** `app.close()` gets this long in `src/index.ts` before the process gives up on it. */
const CLOSE_STEP_MS = 4000;
/** The main thread may stall at most this share of the parse time. */
const MAX_STALL_SHARE = 1 / 4;
/** A parse long enough that a stall of the main thread would show (the page below takes 0.3–1 s). */
const MIN_PARSE_MS = 100;
/** A heap the stub fills in a moment. */
const SMALL_HEAP_MB = 32;
/** Parses waiting at most, as the route's default cap. */
const QUEUE = 8;
/** A time limit well above a worker's start (tsx, cheerio, parse5) on a busy machine. */
const SHORT_LIMIT_MS = 1500;
/** A few ticks of the event loop. */
const TICKS_MS = 50;
/** Equal thread counts in a row, a few ticks apart, before a count is trusted. */
const SETTLED_CHECKS = 4;
/** Far past the 1 s limit of the hanging worker's test. */
const HANG_DEADLINE_MS = 5000;

const warnings: Array<Record<string, unknown>> = [];
let log: FastifyInstance;
const pools: ArticlePool[] = [];

before(() => {
  log = Fastify({
    logger: { level: "info", stream: { write: (line: string) => warnings.push(JSON.parse(line)) } },
  });
});
after(async () => {
  await Promise.all(pools.map((pool) => pool.close()));
  await log.close();
});
beforeEach(() => {
  warnings.length = 0;
});

function pool(options: { workerFile?: URL; timeoutMs?: number; maxHeapMb?: number } = {}) {
  const created = createArticlePool(log.log, {
    workerFile: options.workerFile ?? STUB,
    timeoutMs: options.timeoutMs ?? ARTICLE_PARSE_TIMEOUT_MS,
    maxHeapMb: options.maxHeapMb ?? ARTICLE_WORKER_HEAP_MB,
    maxQueue: QUEUE,
  });
  pools.push(created);
  return created;
}

const warned = (msg: string) => warnings.filter((line) => line.msg === msg);
const upstream = (message: string) => (error: unknown) =>
  error instanceof UpstreamError && error.message === message;

/** Worker threads once those that earlier tests stopped without waiting have exited. */
async function settledThreads(): Promise<number> {
  let count = workerThreads();
  for (let same = 0; same < SETTLED_CHECKS; ) {
    await sleep(TICKS_MS);
    const now = workerThreads();
    same = now === count ? same + 1 : 0;
    count = now;
  }
  return count;
}

/** The `start-end` times the stub's `busy:` parse reports. */
function span(content: string): [number, number] {
  const [start, end] = content.split("-").map(Number);
  assert.ok(start !== undefined && end !== undefined, `no span in ${content}`);
  return [start, end];
}

async function okContent(work: ArticlePool, html: string): Promise<string> {
  const { result } = await work.extract(html, PAGE_URL);
  assert.ok(result.ok, `parse refused: ${JSON.stringify(result)}`);
  return result.article.content;
}

describe("article parse off the main thread", () => {
  let server: Server;
  let origin = "";
  let app: FastifyInstance;
  const lines: Array<Record<string, unknown>> = [];
  // Many small sections: seconds of parsing on the free instance, well under the parse caps
  const page = `<html><body><article>${"<section><h2>Part</h2><p>Some text of the story <a href='/x'>link</a> and <b>more</b>.</p></section>".repeat(8000)}</article></body></html>`;

  before(async () => {
    server = createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(page);
    });
    await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
    origin = `http://${LOOPBACK}:${(server.address() as AddressInfo).port}`;
    app = Fastify({
      logger: { level: "info", stream: { write: (line: string) => lines.push(JSON.parse(line)) } },
    });
  });
  after(async () => {
    await app.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test("the main thread keeps running while a story is parsed", async () => {
    const parse = () =>
      parseArticleByUrl(app, `${origin}/story`, {
        isAllowedAddress: (address) => address === LOOPBACK,
      });
    // The first parse also starts the worker
    await parse();
    lines.length = 0;
    const delay = monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    // The histogram sees a stall only when its own timer fires after it: give it ticks on both sides
    await sleep(TICKS_MS);
    const article = await parse();
    await sleep(TICKS_MS);
    delay.disable();

    const ok = lines.find((line) => line.msg === "article: ok");
    const parseMs = Number(ok?.parseMs);
    assert.ok(parseMs >= MIN_PARSE_MS, `parse too short to tell: ${parseMs} ms`);
    const stallMs = delay.max / 1e6;
    assert.ok(
      stallMs < parseMs * MAX_STALL_SHARE,
      `main thread stalled ${stallMs.toFixed(0)} ms during a ${parseMs} ms parse`,
    );
    assert.ok(article.content.includes("Some text of the story"), "article content missing");
  });
});

describe("article worker failures", () => {
  test("out of heap: that parse is a site failure, the next ones run on a new worker", async () => {
    const work = pool({ maxHeapMb: SMALL_HEAP_MB });
    const dying = work.extract("hog", PAGE_URL);
    const queued = okContent(work, "busy:1");
    await assert.rejects(dying, upstream("Article parser stopped"));
    assert.equal(warned("article: worker died").length, 1);
    assert.equal(warned("article: worker died")[0]?.url, PAGE_URL);
    assert.ok(span(await queued), "queued parse lost");
    assert.ok(span(await okContent(work, "busy:1")), "next parse lost");
  });

  test("a parse past the time limit is stopped; the worker is replaced", async () => {
    const work = pool({ timeoutMs: SHORT_LIMIT_MS });
    await okContent(work, "busy:1");
    await assert.rejects(work.extract("busy:60000", PAGE_URL), upstream("Article parse timed out"));
    assert.equal(warned("article: parse timed out").length, 1);
    assert.ok(span(await okContent(work, "busy:1")), "no parse after the time limit");
  });

  test("the time limit counts each parse from its own start, not from the queue", async () => {
    const work = pool({ timeoutMs: SHORT_LIMIT_MS });
    await okContent(work, "busy:1");
    const queued = Array.from({ length: 4 }, () => okContent(work, "busy:500"));
    // 2 s of parses in all: each is under the 1.5 s limit, the last one waited 1.5 s
    for (const content of await Promise.all(queued)) assert.ok(span(content));
    assert.equal(warned("article: parse timed out").length, 0);
  });

  test("an error thrown by the parser stays a bug (500), not a site failure", async () => {
    const work = pool({ workerFile: REAL });
    await assert.rejects(work.extract("<p>x</p>", "not a url"), (error: unknown) => {
      assert.ok(error instanceof Error, "not an Error");
      assert.ok(!(error instanceof UpstreamError), "mapped to a site failure");
      assert.match(error.message, /Invalid URL/);
      assert.match(String(error.stack), /articleExtract/, "the parser's own stack is lost");
      return true;
    });
    assert.equal(warned("article: worker died").length, 0);
  });

  test("a worker that cannot start fails the parse as a site failure, every time", async () => {
    const work = pool({ workerFile: new URL("./fixtures/no-such-worker.ts", import.meta.url) });
    await assert.rejects(work.extract("<p>x</p>", PAGE_URL), upstream("Article parser stopped"));
    await assert.rejects(work.extract("<p>x</p>", PAGE_URL), upstream("Article parser stopped"));
    const failed = warned("article: worker failed to start");
    assert.equal(failed.length, 2);
    assert.match(String(failed[0]?.error), /no-such-worker/);
  });

  test("a worker that cannot even be created fails the parse as a site failure", async () => {
    const work = pool({ workerFile: new URL("https://example.com/worker.js") });
    await assert.rejects(work.extract("<p>x</p>", PAGE_URL), upstream("Article parser stopped"));
    assert.equal(warned("article: worker failed to start").length, 1);
  });

  test("a worker that hangs while loading is stopped by the time limit", async () => {
    const work = pool({
      workerFile: new URL("./fixtures/article-worker-hang.ts", import.meta.url),
      timeoutMs: 1000,
    });
    // Its own deadline: without the limit the parse would wait for good
    const parse = work.extract("<p>x</p>", PAGE_URL);
    await assert.rejects(
      withinDeadline(parse, HANG_DEADLINE_MS, "the hanging parse"),
      upstream("Article parse timed out"),
    );
    assert.equal(warned("article: parse timed out").length, 1);
  });
});

describe("article worker started ahead of the first parse", () => {
  test("warm starts one worker, and the first parse runs on it", async () => {
    const before = await settledThreads();
    const work = pool();
    work.warm();
    work.warm();
    // A thread shows in the report a moment after it is created
    await eventually(() => workerThreads() > before, HANG_DEADLINE_MS, "no worker after warm");
    await sleep(TICKS_MS);
    assert.equal(workerThreads(), before + 1, "warm did not start exactly one worker");
    assert.match(await okContent(work, "<article><p>Warm</p></article>"), /Warm/);
    assert.equal(workerThreads(), before + 1, "the parse started another worker");
    await work.close();
    work.warm();
    await sleep(TICKS_MS);
    assert.equal(workerThreads(), before, "warm after close started a worker");
  });

  test("a warm worker that cannot start is logged; the parse tries a new one", async () => {
    const work = pool({ workerFile: new URL("./fixtures/no-such-worker.ts", import.meta.url) });
    work.warm();
    const logged = () => warned("article: worker failed to start").length === 1;
    await eventually(logged, HANG_DEADLINE_MS, "no warning from warm");
    await assert.rejects(work.extract("<p>x</p>", PAGE_URL), upstream("Article parser stopped"));
    const failed = warned("article: worker failed to start");
    assert.equal(failed.length, 2);
    assert.equal(failed[0]?.url, undefined);
    assert.equal(failed[1]?.url, PAGE_URL);
  });

  test("a worker that cannot even be created is logged by warm, not thrown", () => {
    const work = pool({ workerFile: new URL("https://example.com/worker.js") });
    work.warm();
    assert.equal(warned("article: worker failed to start").length, 1);
  });
});

describe("article worker queue and close", () => {
  test("parses run one at a time, in arrival order", async () => {
    const work = pool();
    const contents = await Promise.all(
      Array.from({ length: QUEUE }, () => okContent(work, "busy:30")),
    );
    const spans = contents.map(span);
    for (let index = 1; index < spans.length; index += 1) {
      const [start] = spans[index] ?? [0];
      const [, previousEnd] = spans[index - 1] ?? [0, 0];
      assert.ok(start >= previousEnd, `parse ${index} started before parse ${index - 1} ended`);
    }
  });

  test("close during a parse ends it within the shutdown step and leaves no worker", async () => {
    const before = workerThreads();
    const work = pool();
    await okContent(work, "busy:1");
    const running = assert.rejects(
      work.extract("busy:10000", PAGE_URL),
      upstream("Article parser closed"),
    );
    const queued = assert.rejects(
      work.extract("busy:1", PAGE_URL),
      upstream("Article parser closed"),
    );
    // Into the worker, not still in the queue
    await sleep(TICKS_MS);
    await withinDeadline(work.close(), CLOSE_STEP_MS, "close()");
    await withinDeadline(running, CLOSE_STEP_MS, "the running parse");
    await withinDeadline(queued, CLOSE_STEP_MS, "the queued parse");
    await assert.rejects(work.extract("<p>x</p>", PAGE_URL), upstream("Article parser closed"));
    assert.equal(workerThreads(), before);
  });
});
