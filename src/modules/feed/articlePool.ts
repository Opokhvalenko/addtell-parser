import { Worker } from "node:worker_threads";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { UpstreamError } from "../../utils/safe-fetch.js";
import { createSemaphore } from "../../utils/semaphore.js";
import type { ExtractResult } from "./articleExtract.js";

/**
 * One parse at most this long, counted from the moment it reaches the worker. The slowest first
 * open on prod took 4.3 s and a page at the parse caps 12 s on a prod-like CPU, so it stops
 * only a runaway, never a queue.
 */
export const ARTICLE_PARSE_TIMEOUT_MS = 20_000;
/**
 * The worker's heap. A page at the parse caps peaked at 233 MB for the whole process; the
 * instance has 512 MB, of which the server takes about 120 MB idle.
 */
export const ARTICLE_WORKER_HEAP_MB = 256;
/** Parses waiting for the worker when the app has no config: the default `ARTICLE_MAX_IN_FLIGHT`. */
const DEFAULT_MAX_QUEUE = 8;

/** What the main thread sends: the fetched page and its URL. */
export type ArticleTask = { html: string; pageUrl: string };
/**
 * What the worker sends: once `ready` after loading, then one reply per task. A thrown error
 * crosses the thread as an `Error` with its stack.
 */
export type WorkerReply = { ready: true } | { result: ExtractResult } | { error: Error };

export type ArticlePoolOptions = {
  /** The worker entry; tests point it at a broken one. */
  workerFile: URL;
  timeoutMs: number;
  maxHeapMb: number;
  /** Parses waiting at most; the route refuses past `ARTICLE_MAX_IN_FLIGHT` before that. */
  maxQueue: number;
};

export type Extracted = {
  result: ExtractResult;
  /** Time in the worker, from the task reaching it to the reply. */
  parseMs: number;
};

export type ArticlePool = {
  extract(html: string, pageUrl: string): Promise<Extracted>;
  /** Starts the worker now, so the first parse does not wait for it to load. */
  warm(): void;
  close(): Promise<void>;
};

const OWN_URL = import.meta.url;
/** `.ts` under tsx (tests, `npm run dev`), `.js` in `dist`. */
const OWN_EXTENSION = OWN_URL.slice(OWN_URL.lastIndexOf("."));

function defaultOptions(maxQueue: number): ArticlePoolOptions {
  return {
    workerFile: new URL(`./articleWorker${OWN_EXTENSION}`, OWN_URL),
    timeoutMs: ARTICLE_PARSE_TIMEOUT_MS,
    maxHeapMb: ARTICLE_WORKER_HEAP_MB,
    maxQueue,
  };
}

function spawn({ workerFile, maxHeapMb }: ArticlePoolOptions): Worker {
  const resourceLimits = { maxOldGenerationSizeMb: maxHeapMb };
  if (!workerFile.pathname.endsWith(".ts")) return new Worker(workerFile, { resourceLimits });
  // A thread does not get tsx's loader, and the parent's flags (the test setup file) must not
  // run in it: it registers tsx itself, then loads the entry
  const tsx = import.meta.resolve("tsx/esm/api");
  const code = `const { register } = await import(${JSON.stringify(tsx)}); register(); await import(${JSON.stringify(workerFile.href)});`;
  return new Worker(new URL(`data:text/javascript,${encodeURIComponent(code)}`), {
    execArgv: [],
    resourceLimits,
  });
}

type Live = { worker: Worker; ready: boolean; error?: string };
type Pending = {
  url: string;
  resolve(value: Extracted): void;
  reject(error: Error): void;
  timer?: NodeJS.Timeout;
  startedAt?: number;
};
/** The one worker and the task it runs; `live` is null until one is started. */
type Slot = {
  readonly log: FastifyBaseLogger;
  readonly options: ArticlePoolOptions;
  live: Live | null;
  pending: Pending | null;
  closed: boolean;
};

/** Ends the current task; the idle worker no longer keeps the process alive. */
function finish(slot: Slot): Pending | null {
  const task = slot.pending;
  if (task?.timer) clearTimeout(task.timer);
  slot.pending = null;
  slot.live?.worker.unref();
  return task;
}

/** (Re)starts the task's time limit: from the post, then again once a new worker has loaded. */
function startClock(slot: Slot, self: Live, task: Pending): void {
  if (task.timer) clearTimeout(task.timer);
  task.startedAt = performance.now();
  task.timer = setTimeout(() => {
    finish(slot);
    slot.live = null;
    void self.worker.terminate();
    slot.log.warn({ url: task.url, timeoutMs: slot.options.timeoutMs }, "article: parse timed out");
    task.reject(new UpstreamError("Article parse timed out"));
  }, slot.options.timeoutMs);
}

function onReply(slot: Slot, self: Live, reply: WorkerReply): void {
  if (slot.live !== self) return;
  if ("ready" in reply) {
    self.ready = true;
    if (slot.pending) startClock(slot, self, slot.pending);
    return;
  }
  const task = finish(slot);
  if (!task) return;
  if ("error" in reply) {
    task.reject(reply.error);
    return;
  }
  const parseMs = Math.round(performance.now() - (task.startedAt ?? 0));
  task.resolve({ result: reply.result, parseMs });
}

/** Also for an idle worker: one started ahead of the first parse may fail with no task. */
function onExit(slot: Slot, self: Live, code: number): void {
  if (slot.live !== self) return;
  slot.live = null;
  const task = finish(slot);
  const msg = self.ready ? "article: worker died" : "article: worker failed to start";
  slot.log.warn({ url: task?.url, code, error: self.error }, msg);
  task?.reject(new UpstreamError("Article parser stopped"));
}

function start(slot: Slot): Live {
  const self: Live = { worker: spawn(slot.options), ready: false };
  self.worker.on("message", (reply: WorkerReply) => onReply(slot, self, reply));
  // Out of heap, a failed import: the exit that follows fails the task
  self.worker.on("error", (error: Error) => {
    self.error = error.message;
  });
  self.worker.on("exit", (code: number) => onExit(slot, self, code));
  return self;
}

/** The current worker, or a new one; null when it cannot even be created (logged). */
function ensureLive(slot: Slot, url?: string): Live | null {
  if (slot.live) return slot.live;
  try {
    slot.live = start(slot);
    return slot.live;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    slot.log.warn({ url, error: message }, "article: worker failed to start");
    return null;
  }
}

/** Loads a worker before the first parse needs it; idle, it does not keep the process alive. */
function warmSlot(slot: Slot): void {
  if (slot.closed || slot.live) return;
  ensureLive(slot)?.worker.unref();
}

function runTask(slot: Slot, html: string, pageUrl: string): Promise<Extracted> {
  return new Promise((resolve, reject) => {
    if (slot.closed) {
      reject(new UpstreamError("Article parser closed"));
      return;
    }
    const self = ensureLive(slot, pageUrl);
    if (!self) {
      reject(new UpstreamError("Article parser stopped"));
      return;
    }
    const task: Pending = { url: pageUrl, resolve, reject };
    slot.pending = task;
    self.worker.ref();
    self.worker.postMessage({ html, pageUrl } satisfies ArticleTask);
    // A worker that hangs while loading is stopped too; its load does not count once it is ready
    startClock(slot, self, task);
  });
}

/** Fails the running parse and every later one, and stops the worker. */
async function closeSlot(slot: Slot): Promise<void> {
  slot.closed = true;
  const self = slot.live;
  finish(slot)?.reject(new UpstreamError("Article parser closed"));
  slot.live = null;
  await self?.worker.terminate();
}

/**
 * Parses articles in one worker thread, one at a time, so a story no longer blocks every other
 * request. A worker that dies, runs out of heap or passes the time limit fails its own parse
 * with an `UpstreamError` (502) and is replaced for the next one; an error thrown by the parser
 * itself is a bug and comes back as that error (500).
 */
export function createArticlePool(
  log: FastifyBaseLogger,
  options: ArticlePoolOptions = defaultOptions(DEFAULT_MAX_QUEUE),
): ArticlePool {
  const slot: Slot = { log, options, live: null, pending: null, closed: false };
  const queue = createSemaphore({ concurrency: 1, maxQueue: options.maxQueue });
  return {
    extract: (html, pageUrl) => queue.run(() => runTask(slot, html, pageUrl)),
    warm: () => warmSlot(slot),
    close: () => closeSlot(slot),
  };
}

const pools = new WeakMap<FastifyInstance, ArticlePool>();

/** The app's pool; its worker starts with `warmArticlePool` or the first parse. */
export function articlePoolFor(app: FastifyInstance): ArticlePool {
  let pool = pools.get(app);
  if (!pool) {
    const maxQueue = app.hasDecorator("config")
      ? app.config.ARTICLE_MAX_IN_FLIGHT
      : DEFAULT_MAX_QUEUE;
    pool = createArticlePool(app.log, defaultOptions(maxQueue));
    pools.set(app, pool);
  }
  return pool;
}

/**
 * Starts the app's worker once the server listens: on a small instance it takes seconds to
 * load, and the first story would wait for it while slowing every other request.
 */
export function warmArticlePool(app: FastifyInstance): void {
  articlePoolFor(app).warm();
}

/**
 * Stops the app's worker, also one a request starts later (it gets 502). For `preClose`, so a
 * running parse ends before the server waits for its requests.
 */
export async function closeArticlePool(app: FastifyInstance): Promise<void> {
  await articlePoolFor(app).close();
}
