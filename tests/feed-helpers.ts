import type { FastifyInstance } from "fastify";
import type { FeedRefresher } from "../src/modules/feed/feedRefresh.js";
import type { FeedParser, ParsedFeed } from "../src/modules/feed/feedService.js";
import { HOUR_MS, MINUTE_MS } from "./setup.js";

// Fake feed sources and a replaceable refresher for the feed tests: no network

/** Upper bound for tests that would hang forever if a wait regressed. */
export const HANG_GUARD = { timeout: 5_000 };

/** Runs `fn` with `refresher` in place of the app's own; restored afterwards. */
export async function withAppRefresher<T>(
  app: FastifyInstance,
  refresher: FeedRefresher,
  fn: () => Promise<T>,
): Promise<T> {
  const real = { ...app.feedRefresher };
  Object.assign(app.feedRefresher, refresher);
  try {
    return await fn();
  } finally {
    Object.assign(app.feedRefresher, real);
  }
}

/** A promise the test resolves itself, to hold a fake fetch open. */
export function gate() {
  let release: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { opened, release };
}

/** A parser that never touches the network and counts its calls per URL. */
export function fakeParser(feeds: (url: string) => ParsedFeed | Promise<ParsedFeed>) {
  const calls = new Map<string, number>();
  const parse: FeedParser = async (_app, url) => {
    calls.set(url, (calls.get(url) ?? 0) + 1);
    return feeds(url);
  };
  return { parse, calls };
}

/** An hour ago: well inside `FEEDS_MAX_AGE_DAYS`, so the item is served and kept. */
export function recent(): Date {
  return new Date(Date.now() - HOUR_MS);
}

export function items(prefix: string, count: number, from: Date) {
  return Array.from({ length: count }, (_, n) => ({
    link: `https://example.com/${prefix}/${n}`,
    title: `${prefix} ${n}`,
    pubDate: new Date(from.getTime() + n * MINUTE_MS).toUTCString(),
  }));
}
