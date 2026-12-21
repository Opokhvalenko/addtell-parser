import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { describe, test } from "node:test";
import { type Attributes, context, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-proto";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import {
  exporterKinds,
  logProcessorsFromEnv,
  spanProcessorsFromEnv,
} from "../src/telemetry/pipeline.js";
import {
  EMAIL_TEXT,
  IP_HOST,
  MAX_DROPPED_TRACES,
  MAX_LOG_TEXT,
  originOf,
  PrismaRootTraceFilter,
  SanitizingLogRecordExporter,
  SanitizingSpanExporter,
  safeMessage,
  sanitizeAttributes,
  stackFrames,
  urlWithoutQuery,
} from "../src/telemetry/sanitize.js";

const EMAIL = "victim@example.com";
/** Quadratic patterns took seconds on these inputs; linear ones take a few milliseconds. */
const LINEAR_SCAN_BUDGET_MS = 500;
const PRISMA_MESSAGE = `\nInvalid \`prisma.user.create()\` invocation:\n\nUnique constraint failed on the fields: (\`email\`) value "${EMAIL}"`;
const PRISMA_STACK = `PrismaClientKnownRequestError: ${PRISMA_MESSAGE}\n    at Rn.handleRequestError (/app/node_modules/@prisma/client/runtime/library.js:121:7315)\n    at async register (/app/dist/modules/auth/service.js:40:5)`;

function spanPipeline() {
  const memory = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [
      new PrismaRootTraceFilter(
        new SimpleSpanProcessor({ exporter: new SanitizingSpanExporter(memory) }),
      ),
    ],
  });
  // The simple processor exports asynchronously: flush before reading
  const finished = async () => {
    await provider.forceFlush();
    return memory.getFinishedSpans();
  };
  return { finished, tracer: provider.getTracer("sanitize-test") };
}

function logPipeline() {
  const memory = new InMemoryLogRecordExporter();
  const provider = new LoggerProvider({
    processors: [
      new SimpleLogRecordProcessor({ exporter: new SanitizingLogRecordExporter(memory) }),
    ],
  });
  const finished = async () => {
    await provider.forceFlush();
    return memory.getFinishedLogRecords();
  };
  return { finished, logger: provider.getLogger("sanitize-test") };
}

describe("sanitizer: span attributes", () => {
  const leaking: Attributes = {
    "http.url": "https://adtell-api.onrender.com/api/feed?url=secret",
    "http.target": "/api/feed?url=secret",
    "url.query": "url=secret",
    "http.client_ip": "203.0.113.7",
    "client.address": "203.0.113.7",
    "network.peer.address": "203.0.113.7",
    "network.peer.port": 51234,
    "network.local.address": "10.0.0.2",
    "net.peer.ip": "203.0.113.7",
    "net.sock.peer.addr": "203.0.113.7",
    "user_agent.original": "Mozilla/5.0",
    "db.query.text": `db.User.findOne({ email: "${EMAIL}" })`,
    "db.statement": `{"email":"${EMAIL}"}`,
    "tls.certificate.fingerprint": "AB:CD",
    "dns.question.name": "api.tinybird.co",
    // From the caller's Host header and request line on a server span
    "server.address": "adtell-api.onrender.com",
    "server.port": 443,
    "url.path": "/api/whatever-a-scanner-sends",
    "url.full": "https://adtell-api.onrender.com/api/feed",
    // fs spans (B9): only the area label may leave, never a path
    "file.path": "/app/public/assets/tw-embed.css",
    "file.name": "tw-embed.css",
  };
  const kept: Attributes = {
    "http.request.method": "GET",
    "http.response.status_code": 200,
    "http.route": "/api/feed",
    "http.method": "GET",
    "http.status_code": 200,
    "url.scheme": "https",
    "network.protocol.version": "1.1",
    "db.system": "mongodb",
    "db.operation.name": "findOne",
    "db.collection.name": "User",
    "error.type": "500",
    "prisma.model": "User",
    "adtell.fs.area": "static",
  };

  test("drops query strings, addresses, user agents and database queries", () => {
    const out = sanitizeAttributes({ ...leaking, ...kept });
    for (const key of Object.keys(leaking)) assert.equal(key in out, false, key);
  });

  test("keeps method, route, status, system and keys outside the guarded families", () => {
    assert.deepEqual(sanitizeAttributes({ ...leaking, ...kept }), kept);
  });

  test("an outgoing call keeps only scheme and host name: no path, port or query", () => {
    const out = sanitizeAttributes(
      {
        "url.full": "https://blog.example.org:8443/jane-doe/private-post?token=abc#top",
        "url.path": "/jane-doe/private-post",
        "server.address": "blog.example.org",
        "server.port": 8443,
        "http.request.method": "GET",
      },
      true,
    );
    assert.deepEqual(out, {
      "url.full": "https://blog.example.org",
      "server.address": "blog.example.org",
      "http.request.method": "GET",
    });
    assert.equal(sanitizeAttributes({ "url.full": "not a url" }, true)["url.full"], "");
  });

  test("a host given as an IP address is replaced, in the URL and in server.address", () => {
    for (const [full, address] of [
      ["http://203.0.113.5:8080/feed", "203.0.113.5"],
      ["http://[2001:db8::7]/feed", "2001:db8::7"],
    ] as const) {
      const out = sanitizeAttributes({ "url.full": full, "server.address": address }, true);
      assert.deepEqual(out, { "url.full": `http://${IP_HOST}`, "server.address": IP_HOST });
    }
    assert.equal(originOf("https://api.tinybird.co/v0/events?token=x"), "https://api.tinybird.co");
  });

  test("a value that is not an absolute URL is cut at ? or #", () => {
    assert.equal(urlWithoutQuery("/api/feed?url=x"), "/api/feed");
    assert.equal(urlWithoutQuery("/a#b?c"), "/a");
    assert.equal(urlWithoutQuery("/plain"), "/plain");
  });
});

describe("sanitizer: error messages", () => {
  test("a short message without quotes is kept as is", () => {
    assert.equal(safeMessage("Upstream responded 404", "Error"), "Upstream responded 404");
  });

  test("messages that quote values are replaced by the error class", () => {
    const removed = "PrismaClientKnownRequestError (message removed)";
    assert.equal(safeMessage(PRISMA_MESSAGE, "PrismaClientKnownRequestError"), removed);
    for (const message of [
      `no user ${EMAIL}`,
      'bad value "x"',
      "bad value 'x'",
      "bad `x`",
      "bad {x}",
      "a\rb",
      "fetch https://example.org/feed failed",
      "getaddrinfo ENOTFOUND cluster0.abcd.mongodb.net",
      "no feed at blog.example.org",
      "bad page?token=x",
      "bad token=x",
      "connect ECONNREFUSED 203.0.113.7:443",
      "connect ECONNREFUSED 2001:db8::7",
      // An fs error quotes the path it was given (B9)
      "ENOENT: no such file or directory, open '/app/public/x.css'",
    ]) {
      assert.equal(safeMessage(message, "E"), "E (message removed)", message);
    }
  });

  test("the length limit is 120 characters", () => {
    assert.equal(safeMessage("a".repeat(120), "E"), "a".repeat(120));
    assert.equal(safeMessage("a".repeat(121), "E"), "E (message removed)");
    assert.equal(safeMessage("a".repeat(121), ""), "Error (message removed)");
  });

  test("a stack keeps only its call sites", () => {
    assert.equal(
      stackFrames(PRISMA_STACK),
      "    at Rn.handleRequestError (/app/node_modules/@prisma/client/runtime/library.js:121:7315)\n    at async register (/app/dist/modules/auth/service.js:40:5)",
    );
  });
});

describe("sanitizer: exported spans", () => {
  test("attributes, exception events and the status message are cleaned; the span keeps its ids", async () => {
    const { finished, tracer } = spanPipeline();
    const span = tracer.startSpan("GET /api/feed", {
      attributes: { "http.target": "/api/feed?url=secret", "http.route": "/api/feed" },
    });
    const error = new Error(PRISMA_MESSAGE);
    error.name = "PrismaClientKnownRequestError";
    error.stack = PRISMA_STACK;
    span.recordException(error);
    span.setStatus({ code: SpanStatusCode.ERROR, message: PRISMA_MESSAGE });
    span.end();

    const [exported] = await finished();
    assert.ok(exported);
    assert.equal(exported.name, "GET /api/feed");
    assert.equal(exported.spanContext().spanId, span.spanContext().spanId);
    assert.deepEqual(exported.attributes, { "http.route": "/api/feed" });
    assert.equal(exported.status.code, SpanStatusCode.ERROR);
    assert.equal(exported.status.message, "Error (message removed)");
    const attrs = exported.events[0]?.attributes ?? {};
    assert.equal(attrs["exception.type"], "PrismaClientKnownRequestError");
    assert.equal(attrs["exception.message"], "PrismaClientKnownRequestError (message removed)");
    assert.doesNotMatch(String(attrs["exception.stacktrace"]), /@example|Invalid|Unique/);
    assert.match(String(attrs["exception.stacktrace"]), /at async register/);
    assert.doesNotMatch(JSON.stringify(exported.attributes), /secret/);
  });

  test("link attributes are cleaned too", async () => {
    const { finished, tracer } = spanPipeline();
    const other = tracer.startSpan("other");
    other.end();
    const links = [
      {
        context: other.spanContext(),
        attributes: { "client.address": "203.0.113.7", "http.route": "/api/feed" },
      },
    ];
    tracer.startSpan("linked", { links }).end();
    const linked = (await finished()).find((s) => s.name === "linked");
    assert.deepEqual(linked?.links[0]?.attributes, { "http.route": "/api/feed" });
    assert.equal(linked?.links[0]?.context.spanId, other.spanContext().spanId);
  });

  test("the Prisma filter skips onEnding for dropped traces and forgets them on shutdown", async () => {
    const ending: string[] = [];
    const ended: string[] = [];
    const inner = {
      onStart: () => {},
      onEnding: (span: { name: string }) => ending.push(span.name),
      onEnd: (span: { name: string }) => ended.push(span.name),
      forceFlush: async () => {},
      shutdown: async () => {},
    };
    const filter = new PrismaRootTraceFilter(inner);
    const provider = new TracerProvider({ spanProcessors: [filter] });
    const tracer = provider.getTracer("filter-test");
    const root = tracer.startSpan("prisma:client:operation");
    const inRoot = trace.setSpan(context.active(), root);
    tracer.startSpan("prisma:engine:db_query", {}, inRoot).end();
    tracer.startSpan("GET /api/feed").end();
    assert.deepEqual(ending, ["GET /api/feed"]);
    assert.deepEqual(ended, ["GET /api/feed"]);
    // After shutdown the trace is no longer remembered: a late span of it passes through
    await filter.shutdown();
    tracer.startSpan("late child", {}, inRoot).end();
    assert.deepEqual(ended, ["GET /api/feed", "late child"]);
  });

  test("a CLIENT span keeps the called host; a SERVER span keeps neither host nor path", async () => {
    const { finished, tracer } = spanPipeline();
    const attributes = {
      "url.full": "https://blog.example.org/jane-doe/post?token=abc",
      "url.path": "/jane-doe/post",
      "server.address": "blog.example.org",
      "http.route": "/api/articles/:id",
    };
    tracer.startSpan("GET", { kind: SpanKind.CLIENT, attributes }).end();
    tracer.startSpan("GET /api/articles/:id", { kind: SpanKind.SERVER, attributes }).end();
    const [client, server] = await finished();
    assert.deepEqual(client?.attributes, {
      "url.full": "https://blog.example.org",
      "server.address": "blog.example.org",
      "http.route": "/api/articles/:id",
    });
    assert.deepEqual(server?.attributes, { "http.route": "/api/articles/:id" });
  });

  test("a trace that starts with Prisma is dropped whole; Prisma under a request is kept", async () => {
    const { finished, tracer } = spanPipeline();
    const startup = tracer.startSpan("prisma:client:operation");
    const inStartup = trace.setSpan(context.active(), startup);
    tracer.startSpan("prisma:client:serialize", {}, inStartup).end();
    tracer.startSpan("prisma:engine:db_query", {}, inStartup).end();
    startup.end();
    tracer.startSpan("cron tick").end();
    const parent = tracer.startSpan("GET /api/feed");
    tracer.startSpan("prisma:engine:db_query", {}, trace.setSpan(context.active(), parent)).end();
    parent.end();

    const names = (await finished()).map((s) => s.name);
    assert.deepEqual(names, ["cron tick", "prisma:engine:db_query", "GET /api/feed"]);
  });

  test("only the latest Prisma-only traces are remembered", async () => {
    const { finished, tracer } = spanPipeline();
    const roots = Array.from({ length: MAX_DROPPED_TRACES + 1 }, () =>
      tracer.startSpan("prisma:client:operation"),
    );
    const endChild = (i: number) => {
      const root = roots[i];
      assert.ok(root);
      tracer.startSpan(`child ${i}`, {}, trace.setSpan(context.active(), root)).end();
    };
    // The first trace was pushed out by the last one; the second and the last are remembered
    endChild(0);
    endChild(1);
    endChild(MAX_DROPPED_TRACES);
    for (const root of roots) root.end();

    assert.deepEqual(
      (await finished()).map((s) => s.name),
      ["child 0", "prisma:client:operation"],
    );
  });
});

describe("sanitizer: exported log records", () => {
  test("the request line loses its query string and every caller detail", async () => {
    const { finished, logger } = logPipeline();
    logger.emit({
      body: "incoming request",
      attributes: {
        reqId: "req-3",
        req: {
          method: "GET",
          url: "/api/feed?url=secret",
          host: "adtell-api.onrender.com",
          remoteAddress: "203.0.113.7",
          remotePort: 54013,
          clientIp: "203.0.113.7",
          forwardedShape: "xff=- peer=p192=ip",
          headers: { authorization: "Bearer x", cookie: "token=y" },
        },
      },
    });
    const [record] = await finished();
    assert.ok(record);
    assert.deepEqual(record.attributes, {
      reqId: "req-3",
      req: { method: "GET", url: "/api/feed" },
    });
  });

  test("log.error(err) without a message: body and exception keep the class, not the message", async () => {
    const { finished, logger } = logPipeline();
    const error = Object.assign(new Error(PRISMA_MESSAGE), {
      name: "PrismaClientKnownRequestError",
      stack: PRISMA_STACK,
      meta: { target: ["email"], value: EMAIL },
    });
    // What the pino instrumentation emits: pino's `err` as the record's exception, pino's `msg`
    // (here the error message, as pino sets it when no message is given) as the body
    logger.emit({ body: PRISMA_MESSAGE, exception: error });
    const [record] = await finished();
    assert.ok(record);
    assert.equal(record.body, "PrismaClientKnownRequestError (message removed)");
    assert.deepEqual(record.attributes, {
      "exception.type": "PrismaClientKnownRequestError",
      "exception.message": "PrismaClientKnownRequestError (message removed)",
      "exception.stacktrace": stackFrames(PRISMA_STACK),
    });
    assert.doesNotMatch(JSON.stringify(record.attributes), /example\.com/);
  });

  test("an error object under another field keeps its class, code and call sites only", async () => {
    const { finished, logger } = logPipeline();
    logger.emit({
      body: "failed",
      attributes: {
        error: {
          type: "PrismaClientKnownRequestError",
          message: PRISMA_MESSAGE,
          stack: PRISMA_STACK,
          code: "P2002",
          meta: { target: ["email"], value: EMAIL },
        },
      },
    });
    const [record] = await finished();
    assert.ok(record);
    assert.deepEqual(record.attributes.error, {
      type: "PrismaClientKnownRequestError",
      code: "P2002",
      message: "PrismaClientKnownRequestError (message removed)",
      stack: stackFrames(PRISMA_STACK),
    });
  });

  test("a message of its own stays the body; nested arrays are cleaned too", async () => {
    const { finished, logger } = logPipeline();
    logger.emit({
      body: "failed to save",
      attributes: {
        err: { type: "Error", message: "short" },
        list: [{ clientIp: "203.0.113.7", n: 1 }],
      },
    });
    const [record] = await finished();
    assert.ok(record);
    assert.equal(record.body, "failed to save");
    assert.deepEqual(record.attributes.list, [{ n: 1 }]);
  });

  test("error messages logged as strings are cleaned like error objects", async () => {
    const { finished, logger } = logPipeline();
    logger.emit({
      body: "feed: item not stored",
      attributes: {
        err: PRISMA_MESSAGE,
        nested: { errName: "UpstreamError", errMsg: `no feed at ${EMAIL}` },
        error: "connect ECONNREFUSED 203.0.113.7:443",
        msg: "Client error",
        message: "fine",
      },
    });
    // A string `err` reaches the SDK as the exception too: it becomes `exception.message`
    logger.emit({ body: PRISMA_MESSAGE, exception: PRISMA_MESSAGE });
    const [first, second] = await finished();
    assert.ok(first && second);
    assert.deepEqual(first.attributes, {
      err: "Error (message removed)",
      nested: { errName: "UpstreamError", errMsg: "UpstreamError (message removed)" },
      error: "Error (message removed)",
      msg: "Client error",
      message: "fine",
    });
    assert.equal(second.body, "Error (message removed)");
    assert.doesNotMatch(JSON.stringify([first, second]), /example\.com|203\.0/);
  });

  test("any http(s) URL keeps scheme and host only, whatever the field; other strings stay", async () => {
    const { finished, logger } = logPipeline();
    logger.emit({
      body: "feed: item not stored",
      attributes: {
        url: "https://news.example.org:8443/jane-doe/rss?key=secret",
        link: "https://news.example.org/a/1?utm_source=x&email=a%40b.c#top",
        items: ["HTTP://203.0.113.5:8080/x?y=1"],
        title: "Why? Because = reasons",
        nested: { url: "/api/feed?token=x" },
        other: { url: "john@example.com" },
        req: { method: "GET", url: "/api/feed", version: "1.0-free-text" },
      },
    });
    const [record] = await finished();
    assert.ok(record);
    assert.deepEqual(record.attributes, {
      url: "https://news.example.org",
      link: "https://news.example.org",
      items: [`http://${IP_HOST}`],
      title: "Why? Because = reasons",
      nested: { url: "/api/feed" },
      other: { url: "" },
      req: { method: "GET", url: "/api/feed" },
    });
  });

  test("an address quoted in a body is reduced: URL to its host, IP replaced", async () => {
    const { finished, logger } = logPipeline();
    logger.emit({ body: "Server listening at http://10.0.0.5:10000/x?y=1" });
    logger.emit({ body: "peer 203.0.113.7 closed; see https://blog.example.org/jane" });
    logger.emit({ body: "incoming request" });
    const bodies = (await finished()).map((r) => r.body);
    assert.deepEqual(bodies, [
      `Server listening at http://${IP_HOST}`,
      `peer ${IP_HOST} closed; see https://blog.example.org`,
      "incoming request",
    ]);
  });

  test("IPv6 and email addresses in a body or any field are replaced; clock times stay", async () => {
    const { finished, logger } = logPipeline();
    logger.emit({ body: "connect ECONNREFUSED ::1:3000" });
    logger.emit({ body: "peer fe80::1 or 2001:db8:85a3::8a2e:370:7334 at 12:30:45" });
    logger.emit({ body: "connect ECONNREFUSED ::1: refused; from:fe80::1, address:2001:db8::1" });
    logger.emit({ body: "Foo::bar, Foo::ba, ::bar, mac aa:bb:cc:dd:ee:ff" });
    logger.emit({
      body: "sign-up refused",
      attributes: {
        email: EMAIL,
        reason: `taken by ${EMAIL} from 203.0.113.7`,
        contact: `mailto:${EMAIL}. (${EMAIL})`,
        at: "2026-12-15T10:20:30.000Z",
        id: "6750a1b2c3d4e5f6a7b8c9d0",
      },
    });
    const [first, second, nextToColon, words, third] = await finished();
    assert.ok(first && second && nextToColon && words && third);
    assert.equal(first.body, `connect ECONNREFUSED ${IP_HOST}`);
    assert.equal(second.body, `peer ${IP_HOST} or ${IP_HOST} at 12:30:45`);
    assert.equal(
      nextToColon.body,
      `connect ECONNREFUSED ${IP_HOST}: refused; from:${IP_HOST}, address:${IP_HOST}`,
    );
    assert.equal(words.body, "Foo::bar, Foo::ba, ::bar, mac aa:bb:cc:dd:ee:ff");
    assert.deepEqual(third.attributes, {
      email: EMAIL_TEXT,
      reason: `taken by ${EMAIL_TEXT} from ${IP_HOST}`,
      contact: `${EMAIL_TEXT} (${EMAIL_TEXT})`,
      at: "2026-12-15T10:20:30.000Z",
      id: "6750a1b2c3d4e5f6a7b8c9d0",
    });
  });

  test("a long string is cut before the scan and scanned in linear time", async () => {
    const { finished, logger } = logPipeline();
    const long = 200_000;
    const inputs = ["a".repeat(long), `${"a".repeat(long)}@${"b".repeat(long)}`, ":".repeat(long)];
    const started = performance.now();
    for (const text of inputs) logger.emit({ body: "scan", attributes: { detail: text } });
    const records = await finished();
    assert.ok(performance.now() - started < LINEAR_SCAN_BUDGET_MS, "the scan took too long");
    assert.equal(records.length, inputs.length);
    for (const record of records) {
      const detail = record.attributes.detail;
      assert.equal(typeof detail, "string");
      assert.ok(String(detail).length <= MAX_LOG_TEXT * 2, "the text was cut");
    }
  });

  test("strings in an array keep the field's rule: a message list is cleaned as messages", async () => {
    const { finished, logger } = logPipeline();
    logger.emit({
      body: "validation failed",
      attributes: {
        errName: "ValidationError",
        err: [PRISMA_MESSAGE, "short"],
        stack: [PRISMA_STACK],
        url: ["/api/feed?token=x"],
      },
    });
    const [record] = await finished();
    assert.ok(record);
    assert.deepEqual(record.attributes.err, ["ValidationError (message removed)", "short"]);
    assert.deepEqual(record.attributes.stack, [stackFrames(PRISMA_STACK)]);
    assert.deepEqual(record.attributes.url, ["/api/feed"]);
  });

  test("flat exception fields of a log record are cleaned", async () => {
    const { finished, logger } = logPipeline();
    logger.emit({
      body: "failed",
      attributes: {
        "exception.type": "PrismaClientKnownRequestError",
        "exception.message": PRISMA_MESSAGE,
        "exception.stacktrace": PRISMA_STACK,
      },
    });
    const [record] = await finished();
    assert.ok(record);
    assert.deepEqual(record.attributes, {
      "exception.type": "PrismaClientKnownRequestError",
      "exception.message": "PrismaClientKnownRequestError (message removed)",
      "exception.stacktrace": stackFrames(PRISMA_STACK),
    });
  });
});

/** A local OTLP endpoint that keeps the raw request bodies (protobuf: strings stay UTF-8). */
async function otlpReceiver() {
  const bodies: Buffer[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      bodies.push(Buffer.concat(chunks));
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  const received = () => Buffer.concat(bodies).toString("utf8");
  return { url: (path: string) => `http://127.0.0.1:${port}${path}`, received, close };
}

describe("sanitizer: what the OTLP exporters send", () => {
  test("the protobuf request carries the cleaned span and log record, not the originals", async () => {
    const receiver = await otlpReceiver();
    try {
      const traces = new OTLPTraceExporter({ url: receiver.url("/v1/traces") });
      const tracerProvider = new TracerProvider({
        spanProcessors: [new SimpleSpanProcessor({ exporter: new SanitizingSpanExporter(traces) })],
      });
      const span = tracerProvider.getTracer("otlp-test").startSpan("GET /api/feed", {
        attributes: {
          "http.route": "/api/feed",
          "client.address": "203.0.113.7",
          "url.query": "token=s3cr3t",
        },
      });
      const error = new Error(PRISMA_MESSAGE);
      error.stack = PRISMA_STACK;
      span.recordException(error);
      span.end();

      const logs = new OTLPLogExporter({ url: receiver.url("/v1/logs") });
      const loggerProvider = new LoggerProvider({
        processors: [
          new SimpleLogRecordProcessor({ exporter: new SanitizingLogRecordExporter(logs) }),
        ],
      });
      loggerProvider.getLogger("otlp-test").emit({
        body: "incoming request",
        attributes: { req: { url: "/api/feed?token=s3cr3t", clientIp: "203.0.113.7" } },
      });
      await Promise.all([tracerProvider.shutdown(), loggerProvider.shutdown()]);

      const sent = receiver.received();
      for (const kept of ["GET /api/feed", "http.route", "incoming request", "/api/feed"]) {
        assert.ok(sent.includes(kept), `sent ${kept}`);
      }
      for (const secret of ["203.0.113.7", "s3cr3t", EMAIL, "Unique constraint"]) {
        assert.equal(sent.includes(secret), false, `sent ${secret}`);
      }
    } finally {
      await receiver.close();
    }
  });
});

describe("export pipeline from the environment", () => {
  test("unset: OTLP when a collector endpoint is set, else nothing", () => {
    assert.deepEqual(exporterKinds(undefined, undefined), []);
    assert.deepEqual(exporterKinds("", " "), []);
    assert.deepEqual(exporterKinds(undefined, "https://otlp.example/otlp"), ["otlp"]);
  });

  test("listed kinds, case and spaces ignored, duplicates once, none wins", () => {
    assert.deepEqual(exporterKinds("console", undefined), ["console"]);
    assert.deepEqual(exporterKinds(" OTLP , console,otlp", undefined), ["otlp", "console"]);
    assert.deepEqual(exporterKinds("otlp,none", "https://otlp.example"), []);
  });

  test("an unsupported kind is skipped", () => {
    assert.deepEqual(exporterKinds("zipkin,console", undefined), ["console"]);
    assert.deepEqual(exporterKinds("zipkin", "https://otlp.example"), []);
  });

  test("a signal's own endpoint turns on OTLP for that signal only", async () => {
    const env = { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://otlp.example/v1/traces" };
    const spans = spanProcessorsFromEnv(env);
    assert.equal(spans.length, 1);
    assert.equal(logProcessorsFromEnv(env).length, 0);
    const logs = logProcessorsFromEnv({ OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://o/v1/logs" });
    assert.equal(logs.length, 1);
    await Promise.all([...spans, ...logs].map((p) => p.shutdown()));
  });

  test("what the processors from the environment export has passed the sanitizer", async () => {
    // The console exporters print with console.dir: capture it instead of the terminal
    const printed: string[] = [];
    const original = console.dir;
    console.dir = (item: unknown) => void printed.push(JSON.stringify(item));
    try {
      const env = { OTEL_TRACES_EXPORTER: "console", OTEL_LOGS_EXPORTER: "console" };
      const tracerProvider = new TracerProvider({ spanProcessors: spanProcessorsFromEnv(env) });
      const loggerProvider = new LoggerProvider({ processors: logProcessorsFromEnv(env) });
      tracerProvider
        .getTracer("pipeline-test")
        .startSpan("GET /api/feed", { attributes: { "client.address": "203.0.113.7" } })
        .end();
      tracerProvider.getTracer("pipeline-test").startSpan("prisma:client:operation").end();
      loggerProvider
        .getLogger("pipeline-test")
        .emit({ body: "incoming request", attributes: { req: { url: "/api/feed?q=secret" } } });
      await Promise.all([tracerProvider.shutdown(), loggerProvider.shutdown()]);
    } finally {
      console.dir = original;
    }
    const out = printed.join("\n");
    assert.match(out, /GET \/api\/feed/);
    assert.match(out, /incoming request/);
    assert.doesNotMatch(out, /203\.0\.113\.7|secret|prisma:client/);
  });

  test("one batch processor per exporter for spans and logs", async () => {
    const env = { OTEL_TRACES_EXPORTER: "otlp,console", OTEL_LOGS_EXPORTER: "none" };
    const spans = spanProcessorsFromEnv(env);
    const logs = logProcessorsFromEnv(env);
    assert.equal(spans.length, 2);
    assert.equal(logs.length, 0);
    await Promise.all(spans.map((p) => p.shutdown()));
  });
});
