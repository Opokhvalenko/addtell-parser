/** A worker for `article-pool.test.ts` that never finishes loading. */
while (Date.now() > 0) {
  // stuck while loading, before it can say it is ready
}
