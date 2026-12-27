/**
 * Child process of `article-pool-idle.test.ts`: parses one page in the real worker (with `warm`,
 * only starts the worker) and never closes the pool. It must then exit by itself: an idle worker
 * that kept the process alive would hold it until the parent kills it.
 */
import Fastify from "fastify";
import { createArticlePool } from "../../src/modules/feed/articlePool.js";

const pool = createArticlePool(Fastify({ logger: false }).log);
if (process.argv[2] === "warm") {
  pool.warm();
  process.stdout.write("warmed\n");
} else {
  const { result } = await pool.extract(
    "<article><p>Idle check</p></article>",
    "https://example.com/a",
  );
  process.stdout.write(`parsed=${result.ok}\n`);
}
