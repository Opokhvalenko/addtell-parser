import { strict as assert } from "node:assert";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { parseArticleByUrl } from "../src/modules/feed/articleService.js";
import {
  assertSafeUrl,
  isPublicAddress,
  type SafeFetchOptions,
  safeFetch,
  UnsafeUrlError,
  UpstreamError,
} from "../src/utils/safe-fetch.js";
import { closeTestApp, createTestApp } from "./setup.js";

const SMALL_LIMIT_BYTES = 1024;
const BIG_BODY_BYTES = 64 * 1024;
const SHORT_TIMEOUT_MS = 200;
const TIMEOUT_TOLERANCE = 5;
const DRIP_INTERVAL_MS = 50;
/** Wider than SHORT_TIMEOUT_MS: a loaded machine must not flip the redirect chain test. */
const CHAIN_TIMEOUT_MS = 600;
const SLOW_HOP_MS = 300;
/** Between the right total (~CHAIN_TIMEOUT_MS) and a per-hop deadline (~SLOW_HOP_MS + CHAIN_TIMEOUT_MS). */
const CHAIN_BOUND_MS = CHAIN_TIMEOUT_MS + SLOW_HOP_MS / 2;
const LOOPBACK = "127.0.0.1";

const allowLoopbackOnly = (address: string) => address === LOOPBACK;

/** The remote site failed (a 502 for the caller), not a refused URL (a 400). */
const upstreamFailure = (message: RegExp) => (error: unknown) =>
  error instanceof UpstreamError && message.test(error.message);

describe("isPublicAddress", () => {
  const blocked = [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "::1",
    "::",
    "fd00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "2002:c0a8:0101::1", // 6to4 of 192.168.1.1
    "2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff", // last 6to4 address
    "2001:0:4136:e378:8000:63bf:3fff:fdd2", // Teredo
    "2001::", // first of 2001::/23 (special uses)
    "2001:2::1", // benchmarking, inside 2001::/23
    "2001:10::1", // ORCHID, inside 2001::/23
    "2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff", // last of 2001::/23
    "2001:db8::", // first of the documentation range 2001:db8::/32
    "2001:db8:ffff:ffff:ffff:ffff:ffff:ffff", // last of it
    "2002::", // first 6to4 address
    "3fff::", // first of the documentation range 3fff::/20
    "3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff", // last of it
    "1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", // just before 2000::/3
    "4000::", // just past 2000::/3
    "64:ff9b::a9fe:a9fe", // NAT64 of 169.254.169.254
    "64:ff9b:1::a9fe:a9fe", // the same in the local NAT64 range
    "fec0::1", // site-local, deprecated
    "100::1", // discard-only
    "5f00::1", // segment routing
    "fe00::1", // not given out
    "ff02::1", // multicast
    "::7f00:1", // IPv4-compatible 127.0.0.1
    "::fffe:ffff", // near the end of ::/96 (::ffff:… would take the IPv4-mapped path instead)
    "not-an-ip",
  ];
  const allowed = [
    "8.8.8.8",
    "172.32.0.1",
    "1.1.1.1",
    "::ffff:8.8.8.8",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
    "2000::", // first of 2000::/3
    "2000:ffff:ffff:ffff:ffff:ffff:ffff:ffff", // just before 2001::/23
    "2001:200::", // just past 2001::/23
    "2001:db7:ffff:ffff:ffff:ffff:ffff:ffff", // just before 2001:db8::/32
    "2001:db9::", // just past it
    "2001:ffff:ffff:ffff:ffff:ffff:ffff:ffff", // just before 6to4's 2002::/16
    "2003::", // just past it
    "3ffe:ffff:ffff:ffff:ffff:ffff:ffff:ffff", // just before 3fff::/20
    "3fff:1000::", // just past it
    "3fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", // last of 2000::/3
  ];

  for (const address of blocked) {
    test(`blocks ${address}`, () => assert.equal(isPublicAddress(address), false));
  }
  for (const address of allowed) {
    test(`allows ${address}`, () => assert.equal(isPublicAddress(address), true));
  }
});

describe("assertSafeUrl", () => {
  const rejected = [
    "ftp://example.com/feed",
    "file:///etc/passwd",
    "http://user:pass@example.com/",
    "http://127.0.0.1/",
    "http://[::1]/",
    "http://0x7f.0.0.1/", // hex form of 127.0.0.1
    "http://2130706433/", // integer form of 127.0.0.1
    "http://169.254.169.254/latest/meta-data/",
    "not a url",
  ];
  for (const url of rejected) {
    test(`rejects ${url}`, () => assert.throws(() => assertSafeUrl(url), UnsafeUrlError));
  }

  test("accepts a normal https URL", () => {
    assert.equal(assertSafeUrl("https://hnrss.org/frontpage").hostname, "hnrss.org");
  });
});

describe("safeFetch", () => {
  let server: Server;
  let base = "";
  let slowAfterHopHits = 0;

  before(async () => {
    server = createServer((req, res) => {
      if (req.url === "/big") return res.end("x".repeat(BIG_BODY_BYTES));
      if (req.url === "/big-chunked") {
        // No Content-Length: only the streaming byte counter can stop it
        res.write("x".repeat(BIG_BODY_BYTES / 2));
        return res.end("x".repeat(BIG_BODY_BYTES / 2));
      }
      if (req.url === "/slow") return; // never answers
      if (req.url === "/slow-after-hop") {
        slowAfterHopHits += 1;
        return; // never answers
      }
      if (req.url === "/slow-hop") {
        // Answers inside the deadline, then redirects to a page that never answers
        setTimeout(() => {
          res.writeHead(302, { location: "/slow-after-hop" });
          res.end();
        }, SLOW_HOP_MS);
        return;
      }
      if (req.url === "/declared-huge") {
        // Announces a body far over the limit, then sends nothing
        res.writeHead(200, { "content-length": String(BIG_BODY_BYTES) });
        res.flushHeaders();
        return;
      }
      if (req.url === "/drip") {
        // One byte at a time: an idle timeout alone would never fire
        const drip = setInterval(() => res.write("x"), DRIP_INTERVAL_MS);
        res.on("close", () => clearInterval(drip));
        return;
      }
      if (req.url === "/loop") {
        res.writeHead(302, { location: "/loop" });
        return res.end();
      }
      if (req.url === "/to-other-host") {
        const { port } = server.address() as AddressInfo;
        res.writeHead(302, { location: `http://127.0.0.2:${port}/ok` });
        return res.end();
      }
      res.setHeader("content-type", "text/plain");
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
    base = `http://${LOOPBACK}:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });

  test("hostnames are checked after DNS resolution (localhost → 127.0.0.1)", async () => {
    const { port } = server.address() as AddressInfo;
    await assert.rejects(safeFetch(`http://localhost:${port}/ok`), UnsafeUrlError);
  });

  test("fetches an allowed address", async () => {
    const res = await safeFetch(`${base}/ok`, { isAllowedAddress: allowLoopbackOnly });
    assert.equal(res.status, 200);
    assert.equal(res.body, "ok");
  });

  test("stops reading a body over the size limit", async () => {
    await assert.rejects(
      safeFetch(`${base}/big`, {
        isAllowedAddress: allowLoopbackOnly,
        maxBytes: SMALL_LIMIT_BYTES,
      }),
      upstreamFailure(/too large/),
    );
  });

  test("refuses a declared Content-Length over the limit without waiting for the body", async () => {
    await assert.rejects(
      safeFetch(`${base}/declared-huge`, {
        isAllowedAddress: allowLoopbackOnly,
        maxBytes: SMALL_LIMIT_BYTES,
        timeoutMs: SHORT_TIMEOUT_MS,
      }),
      upstreamFailure(/too large/),
    );
  });

  test("stops a chunked body (no Content-Length) over the size limit", async () => {
    await assert.rejects(
      safeFetch(`${base}/big-chunked`, {
        isAllowedAddress: allowLoopbackOnly,
        maxBytes: SMALL_LIMIT_BYTES,
      }),
      upstreamFailure(/too large/),
    );
  });

  test("gives up on an upstream that does not answer, after the configured timeout", async () => {
    const startedAt = Date.now();
    await assert.rejects(
      safeFetch(`${base}/slow`, {
        isAllowedAddress: allowLoopbackOnly,
        timeoutMs: SHORT_TIMEOUT_MS,
      }),
      upstreamFailure(/timed out/),
    );
    // Node's default agent would also time out, but only after 5 s
    assert.ok(Date.now() - startedAt < SHORT_TIMEOUT_MS * TIMEOUT_TOLERANCE);
  });

  test("every fetch opens its own connection: no kept socket skips the address check", async () => {
    let connections = 0;
    const keepAlive = createServer((_req, res) => res.end("ok"));
    keepAlive.on("connection", () => {
      connections += 1;
    });
    await new Promise<void>((resolve) => keepAlive.listen(0, LOOPBACK, resolve));
    try {
      const { port } = keepAlive.address() as AddressInfo;
      for (let i = 0; i < 2; i++) {
        await safeFetch(`http://${LOOPBACK}:${port}/`, { isAllowedAddress: allowLoopbackOnly });
      }
      assert.equal(connections, 2);
    } finally {
      keepAlive.closeAllConnections();
      await new Promise((resolve) => keepAlive.close(resolve));
    }
  });

  test("one deadline covers the whole redirect chain, not each hop", async () => {
    slowAfterHopHits = 0;
    const startedAt = Date.now();
    await assert.rejects(
      safeFetch(`${base}/slow-hop`, {
        isAllowedAddress: allowLoopbackOnly,
        timeoutMs: CHAIN_TIMEOUT_MS,
      }),
      upstreamFailure(/timed out/),
    );
    // The redirect was followed: the second hop is the one that ran out of time
    assert.equal(slowAfterHopHits, 1);
    // A deadline per hop would give the second hop its own full timeout
    assert.ok(Date.now() - startedAt < CHAIN_BOUND_MS);
  });

  test("a slow-drip upstream is cut off by the total deadline, not kept alive byte by byte", async () => {
    const startedAt = Date.now();
    await assert.rejects(
      safeFetch(`${base}/drip`, {
        isAllowedAddress: allowLoopbackOnly,
        timeoutMs: SHORT_TIMEOUT_MS,
      }),
      upstreamFailure(/timed out/),
    );
    assert.ok(Date.now() - startedAt < SHORT_TIMEOUT_MS * TIMEOUT_TOLERANCE);
  });

  test("limits redirects", async () => {
    await assert.rejects(
      safeFetch(`${base}/loop`, { isAllowedAddress: allowLoopbackOnly, maxRedirects: 2 }),
      upstreamFailure(/Too many redirects/),
    );
  });

  test("checks the target of every redirect", async () => {
    await assert.rejects(
      safeFetch(`${base}/to-other-host`, { isAllowedAddress: allowLoopbackOnly }),
      UnsafeUrlError,
    );
  });
});

describe("safeFetch bounded read (stopAtHead)", () => {
  const HEAD_LIMIT_BYTES = 256;
  const CHUNK_GAP_MS = 30;
  const LONG_TIMEOUT_MS = 60_000;
  const QUICK_MS = 1000;
  const CLOSE_WAIT_MS = 1000;
  const HUGE_DECLARED_BYTES = 5 * 1024 * 1024;
  const EURO_UTF8 = [0xe2, 0x82, 0xac]; // "€"
  const TAG = "</head>";
  let server: Server;
  let base = "";
  const closedEarly = new Set<string>();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  const pause = () => new Promise((resolve) => setTimeout(resolve, CHUNK_GAP_MS));
  /** Writes each part as its own chunk (a short gap between them), then ends unless told not to. */
  const sendParts = async (res: ServerResponse, parts: (string | Buffer)[], end = true) => {
    for (const part of parts) {
      if (res.destroyed) return;
      res.write(part);
      await pause();
    }
    if (end && !res.destroyed) res.end();
  };
  /** Records when the client hangs up before the server finished its answer. */
  const watchClose = (key: string, res: ServerResponse) =>
    res.on("close", () => {
      if (!res.writableFinished) closedEarly.add(key);
    });
  const bounded = (path: string, extra: SafeFetchOptions = {}) =>
    safeFetch(`${base}${path}`, {
      isAllowedAddress: allowLoopbackOnly,
      maxBytes: HEAD_LIMIT_BYTES,
      stopAtHead: true,
      ...extra,
    });
  const waitFor = async (check: () => boolean) => {
    const until = Date.now() + CLOSE_WAIT_MS;
    while (!check() && Date.now() < until) await pause();
    return check();
  };
  const timerCount = () =>
    process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;

  before(async () => {
    process.on("unhandledRejection", onUnhandled);
    server = createServer((req, res) => {
      const path = req.url ?? "";
      if (path === "/first") {
        res.setHeader("content-type", "text/html; charset=utf-8");
        return res.end(`<html><head><title>a</title>${TAG}<body>${"x".repeat(BIG_BODY_BYTES)}`);
      }
      if (path === "/split-upper") {
        res.setHeader("content-type", "text/html");
        return void sendParts(res, ["<html><head></HE", "AD><body>rest"]);
      }
      if (path === "/split-char") {
        res.setHeader("content-type", "text/html");
        return void sendParts(res, [
          Buffer.from([...Buffer.from("<head><title>"), EURO_UTF8[0] ?? 0]),
          Buffer.from([...EURO_UTF8.slice(1), ...Buffer.from(`</title>${TAG}<body>`)]),
        ]);
      }
      if (path === "/exact") {
        res.setHeader("content-type", "text/html");
        const lead = "a".repeat(HEAD_LIMIT_BYTES - TAG.length);
        return void sendParts(res, [lead.slice(0, 100), `${lead.slice(100)}${TAG}`, "after"]);
      }
      if (path === "/no-head") {
        res.setHeader("content-type", "text/html");
        return res.end("x".repeat(HEAD_LIMIT_BYTES * 4));
      }
      if (path === "/tag-past-limit") {
        res.setHeader("content-type", "text/html");
        return res.end(`${"a".repeat(HEAD_LIMIT_BYTES - 3)}${TAG}<body>`);
      }
      if (path === "/no-type") return res.end(`<head>${TAG}`);
      if (path === "/declared-huge-head") {
        // Announces 5 MB, sends the head, then never ends
        watchClose(path, res);
        res.writeHead(200, {
          "content-type": "text/html",
          "content-length": String(HUGE_DECLARED_BYTES),
        });
        return void res.write(`<html><head>${TAG}`);
      }
      if (path === "/redirect-big") {
        res.writeHead(302, { location: "/first" });
        return res.end("x".repeat(BIG_BODY_BYTES));
      }
      if (path === "/not-found") {
        watchClose(path, res);
        res.writeHead(404, { "content-type": "text/html" });
        return void sendParts(res, ["<head>", "</head>"], false);
      }
      if (path === "/pdf") {
        watchClose(path, res);
        res.writeHead(200, { "content-type": "application/pdf" });
        return void res.write("%PDF-1.7");
      }
      if (path === "/text") {
        res.setHeader("content-type", "text/plain");
        return res.end(`<head>${TAG}`);
      }
      if (path === "/head-drip") {
        // An open <head> that never closes, sent one byte at a time and never ended
        watchClose(path, res);
        res.writeHead(200, { "content-type": "text/html" });
        res.write("<html><head>");
        const drip = setInterval(() => res.write("x"), CHUNK_GAP_MS);
        res.on("close", () => clearInterval(drip));
        return;
      }
      if (path === "/to-private") {
        res.writeHead(302, { location: "http://10.0.0.1/" });
        return res.end();
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
    base = `http://${LOOPBACK}:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    process.off("unhandledRejection", onUnhandled);
    server.closeAllConnections();
    server.close();
  });

  test("stops at </head> in the first chunk", async () => {
    const res = await bounded("/first");
    assert.equal(res.status, 200);
    assert.equal(res.truncated, false);
    assert.ok(res.body.endsWith(TAG));
    assert.equal(res.body, `<html><head><title>a</title>${TAG}`);
  });

  test("finds </HEAD> split across two chunks, in any case", async () => {
    const res = await bounded("/split-upper");
    assert.equal(res.body, "<html><head></HEAD>");
    assert.equal(res.truncated, false);
  });

  test("a 3-byte character split across chunks is decoded whole", async () => {
    const res = await bounded("/split-char");
    assert.equal(res.body, `<head><title>€</title>${TAG}`);
  });

  test("</head> ending exactly at maxBytes is found", async () => {
    const res = await bounded("/exact");
    assert.equal(res.truncated, false);
    assert.equal(Buffer.byteLength(res.body), HEAD_LIMIT_BYTES);
    assert.ok(res.body.endsWith(TAG));
  });

  test("no </head> within maxBytes: the body is cut at exactly maxBytes", async () => {
    const res = await bounded("/no-head");
    assert.equal(res.truncated, true);
    assert.equal(Buffer.byteLength(res.body), HEAD_LIMIT_BYTES);
  });

  test("</head> after the limit inside one chunk is not found", async () => {
    const res = await bounded("/tag-past-limit");
    assert.equal(res.truncated, true);
    assert.equal(Buffer.byteLength(res.body), HEAD_LIMIT_BYTES);
    assert.ok(!res.body.includes(TAG));
  });

  test("a missing content-type is read as HTML", async () => {
    const res = await bounded("/no-type");
    assert.equal(res.body, `<head>${TAG}`);
  });

  test("a declared 5 MB body is not an error; the read stops at </head> without waiting", async () => {
    const timersBefore = timerCount();
    const startedAt = Date.now();
    const res = await bounded("/declared-huge-head", { timeoutMs: LONG_TIMEOUT_MS });
    assert.equal(res.body, `<html><head>${TAG}`);
    assert.ok(Date.now() - startedAt < QUICK_MS);
    assert.ok(await waitFor(() => closedEarly.has("/declared-huge-head")));
    // The deadline timer is cleared on the early stop
    assert.ok(timerCount() <= timersBefore);
  });

  test("a redirect body is not read; the next hop answers", async () => {
    const res = await bounded("/redirect-big");
    assert.equal(res.status, 200);
    assert.ok(res.body.endsWith(TAG));
    assert.ok(res.url.endsWith("/first"));
  });

  test("a 404 is resolved with an empty body and the socket closed early", async () => {
    const res = await bounded("/not-found", { timeoutMs: LONG_TIMEOUT_MS });
    assert.equal(res.status, 404);
    assert.equal(res.body, "");
    assert.ok(await waitFor(() => closedEarly.has("/not-found")));
  });

  test("a 2xx PDF is resolved with an empty body and the socket closed early", async () => {
    const res = await bounded("/pdf", { timeoutMs: LONG_TIMEOUT_MS });
    assert.equal(res.status, 200);
    assert.equal(res.contentType, "application/pdf");
    assert.equal(res.body, "");
    assert.ok(await waitFor(() => closedEarly.has("/pdf")));
  });

  test("a present non-HTML content-type gives an empty body", async () => {
    const res = await bounded("/text");
    assert.equal(res.body, "");
  });

  test("a slow head under the limit fails at the deadline, socket closed, timer cleared", async () => {
    const timersBefore = timerCount();
    await assert.rejects(
      bounded("/head-drip", { timeoutMs: SHORT_TIMEOUT_MS }),
      upstreamFailure(/timed out/),
    );
    assert.ok(await waitFor(() => closedEarly.has("/head-drip")));
    assert.ok(timerCount() <= timersBefore);
  });

  test("a redirect to a private address is still refused", async () => {
    await assert.rejects(bounded("/to-private"), UnsafeUrlError);
  });

  test("without stopAtHead the size limit still fails and no truncated flag is set", async () => {
    await assert.rejects(
      safeFetch(`${base}/no-head`, {
        isAllowedAddress: allowLoopbackOnly,
        maxBytes: HEAD_LIMIT_BYTES,
      }),
      upstreamFailure(/too large/),
    );
    const res = await safeFetch(`${base}/no-type`, { isAllowedAddress: allowLoopbackOnly });
    assert.equal(res.body, `<head>${TAG}`);
    assert.equal("truncated" in res, false);
  });

  test("no unhandled rejection after the early stops", async () => {
    await pause();
    assert.deepEqual(unhandled, []);
  });
});

describe("feed and article routes", () => {
  let app: FastifyInstance;

  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await closeTestApp(app);
  });

  test("/api/feed refuses URLs outside the configured sources", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/feed?url=${encodeURIComponent("http://169.254.169.254/latest/meta-data/")}`,
    });
    assert.equal(res.statusCode, 400);
    assert.equal(await app.prisma.feed.count(), 0, "nothing may be stored for a refused URL");
  });

  test("/api/article requires a session", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/article?url=${encodeURIComponent("https://example.com/")}`,
    });
    assert.equal(res.statusCode, 401);
  });

  test("an error status from the site is an upstream failure (some sites answer bots 401)", async () => {
    const site = createServer((_req, res) => {
      res.writeHead(401);
      res.end("bots not allowed");
    });
    await new Promise<void>((resolve) => site.listen(0, LOOPBACK, resolve));
    const { port } = site.address() as AddressInfo;
    try {
      await assert.rejects(
        parseArticleByUrl(app, `http://${LOOPBACK}:${port}/story`, {
          isAllowedAddress: allowLoopbackOnly,
        }),
        upstreamFailure(/401/),
      );
    } finally {
      site.close();
    }
  });

  // The stored-link cases (502, internal addresses) are in article-routes.test.ts
  test("/api/article refuses an internal address that is not a feed link (404, no fetch)", async () => {
    const register = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "ssrf@example.com", password: "password-123" },
    });
    const token = register.cookies.find((c) => c.name === "token")?.value ?? "";
    const res = await app.inject({
      method: "GET",
      url: `/api/article?url=${encodeURIComponent("http://127.0.0.1:1/")}`,
      headers: { cookie: `token=${token}` },
    });
    assert.equal(res.statusCode, 404);
  });
});
