import { parentPort } from "node:worker_threads";
import { extractArticle } from "../../src/modules/feed/articleExtract.js";
import type { ArticleTask, WorkerReply } from "../../src/modules/feed/articlePool.js";

/**
 * A worker for `article-pool.test.ts` that misbehaves on request. `busy:<ms>` keeps the thread
 * busy (a slow parse) and answers with its start and end times; `hog` fills the heap until the
 * thread dies; any other page goes to the real parser.
 */
const port = parentPort;
if (!port) throw new Error("article-worker-stub runs only as a worker thread");

const reply = (message: WorkerReply): void => port.postMessage(message);

function busy(ms: number): WorkerReply {
  const start = Date.now();
  while (Date.now() - start < ms) {
    // a parse that takes `ms` of CPU
  }
  const article = { url: "about:busy", html: "", content: `${start}-${Date.now()}` };
  return { result: { ok: true, article } };
}

function hog(): never {
  const kept: number[][] = [];
  for (;;) kept.push(new Array(1_000_000).fill(kept.length));
}

port.on("message", ({ html, pageUrl }: ArticleTask) => {
  if (html.startsWith("busy:")) {
    reply(busy(Number(html.slice("busy:".length))));
    return;
  }
  if (html === "hog") hog();
  try {
    reply({ result: extractArticle(html, pageUrl) });
  } catch (error) {
    reply({ error: error instanceof Error ? error : new Error(String(error)) });
  }
});
reply({ ready: true });
