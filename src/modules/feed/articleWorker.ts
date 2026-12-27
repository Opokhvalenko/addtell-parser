import { parentPort } from "node:worker_threads";
import { extractArticle } from "./articleExtract.js";
import type { ArticleTask, WorkerReply } from "./articlePool.js";

/** Worker entry of `articlePool.ts`: parses each page it is sent. */
const port = parentPort;
if (!port) throw new Error("articleWorker runs only as a worker thread");

const reply = (message: WorkerReply): void => port.postMessage(message);

port.on("message", ({ html, pageUrl }: ArticleTask) => {
  try {
    reply({ result: extractArticle(html, pageUrl) });
  } catch (error) {
    // Sent whole: the main thread logs the parser's own stack
    reply({ error: error instanceof Error ? error : new Error(String(error)) });
  }
});
reply({ ready: true });
