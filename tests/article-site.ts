import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { createTestAppWithEnv } from "./setup.js";

// A local news site and feed items for the article route tests

export const LOOPBACK = "127.0.0.1";
export const FEED_URL = "https://feeds.example.test/rss";

// Every optional field of the parsed article is present, so the whole-article checks cover them all
const ARTICLE_HTML =
  '<html><head><title>Story title</title><link rel="canonical" href="https://news.example.test/story">' +
  '<meta name="description" content="Story summary"><meta name="author" content="Story author"></head>' +
  '<body><article><time datetime="2026-12-01T10:00:00Z">1 Dec</time><p>Story body text.</p></article></body></html>';

/** A local "news site" that counts requests and records their paths. */
export type Site = {
  origin: string;
  paths: string[];
  /** Holds every request until `release()` (for the in-flight cap). */
  hold(): void;
  release(): void;
  close(): Promise<void>;
};

export async function startSite(
  handle: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(ARTICLE_HTML);
  },
): Promise<Site> {
  const paths: string[] = [];
  let held: (() => void)[] | null = null;
  const server = createServer((req, res) => {
    paths.push(req.url ?? "");
    if (held) held.push(() => handle(req, res));
    else handle(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://${LOOPBACK}:${port}`,
    paths,
    hold: () => {
      held = [];
    },
    release: () => {
      const waiting = held ?? [];
      held = null;
      for (const run of waiting) run();
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Waits until the site has seen `count` requests; fails instead of hanging. */
export async function waitForRequests(site: Site, count: number, deadlineMs = 2000): Promise<void> {
  const end = Date.now() + deadlineMs;
  while (site.paths.length < count) {
    if (Date.now() > end) throw new Error(`the site saw ${site.paths.length} of ${count} requests`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export function appWith(env: Record<string, string> = {}): Promise<FastifyInstance> {
  return createTestAppWithEnv({ FEEDS_SOURCES: FEED_URL, ...env });
}

/** Lets the article fetch reach the local site; `strict` puts the production policy back. */
export function allowLocal(app: FastifyInstance) {
  app.articleFetchOptions.isAllowedAddress = (address) => address === LOOPBACK;
}

export function strict(app: FastifyInstance) {
  delete app.articleFetchOptions.isAllowedAddress;
}

export async function seedItem(
  app: FastifyInstance,
  link: string,
  opts: { feedUrl?: string; pubDate?: Date | null; createdAt?: Date } = {},
): Promise<string> {
  const url = opts.feedUrl ?? FEED_URL;
  const feed = await app.prisma.feed.upsert({ where: { url }, update: {}, create: { url } });
  const item = await app.prisma.feedItem.create({
    data: {
      feedId: feed.id,
      link,
      title: "Story",
      pubDate: opts.pubDate === undefined ? new Date() : opts.pubDate,
      ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
    },
  });
  return item.id;
}

/** Registers a user and returns the session cookie for the old, signed-in route. */
export async function signIn(app: FastifyInstance, email: string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, password: "password-123" },
  });
  return `token=${res.cookies.find((c) => c.name === "token")?.value ?? ""}`;
}
