import { strict as assert } from "node:assert";
import { AsyncLocalStorage } from "node:async_hooks";
import { after, before, describe, test } from "node:test";
import {
  type Context,
  type ContextManager,
  context,
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { PrismaClientKnownRequestError } from "@prisma/client/runtime/library";
import Fastify, { type FastifyInstance } from "fastify";
import errorHandling from "../src/plugins/error-handling.plugin.js";
import otel from "../src/plugins/otel.plugin.js";

/**
 * The plugin works on the span instrumentation-http makes active. Here a test span stands in
 * for it, carried through Fastify by AsyncLocalStorage as the SDK's context manager does.
 */
class TestContextManager implements ContextManager {
  private readonly store = new AsyncLocalStorage<Context>();
  active(): Context {
    return this.store.getStore() ?? ROOT_CONTEXT;
  }
  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    ctx: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    return this.store.run(ctx, () => fn.call(thisArg, ...args));
  }
  bind<T>(_ctx: Context, target: T): T {
    return target;
  }
  enable(): this {
    return this;
  }
  disable(): this {
    this.store.disable();
    return this;
  }
}

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
const tracer = provider.getTracer("otel-plugin-test");
const SERVER_SPAN = "server";

let app: FastifyInstance;

/** One request inside its own server span; returns the status and the ended span. */
async function call(url: string) {
  exporter.reset();
  const statusCode = await tracer.startActiveSpan(SERVER_SPAN, async (span) => {
    const res = await app.inject({ url });
    span.end();
    return res.statusCode;
  });
  const span = exporter.getFinishedSpans()[0];
  assert.ok(span, `a span for ${url}`);
  return { statusCode, span };
}

describe("otel plugin on the request span", () => {
  before(async () => {
    context.setGlobalContextManager(new TestContextManager());
    trace.setGlobalTracerProvider(provider);
    app = Fastify();
    await app.register(errorHandling);
    await app.register(otel);
    app.get("/items/:id", async () => ({ ok: true }));
    app.get("/server", async () => {
      throw new Error("boom");
    });
    app.get("/upstream", async () => {
      throw Object.assign(new Error("Upstream responded 404"), { statusCode: 502 });
    });
    app.get("/unavailable", async () => {
      throw Object.assign(new Error("Analytics store unavailable"), { statusCode: 503 });
    });
    app.get("/limited", async () => {
      // What the rate limiter throws: a plain object, not an Error
      throw { statusCode: 429, message: "Too Many Requests" };
    });
    app.get("/client", async () => {
      throw Object.assign(new Error("Bad input"), { statusCode: 400 });
    });
    app.get("/unique", async () => {
      throw new PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "6.19.3",
      });
    });
    await app.ready();
  });

  after(async () => {
    await app.close();
    await provider.shutdown();
    context.disable();
    trace.disable();
  });

  test("the span is named after the route pattern, never the URL", async () => {
    const { statusCode, span } = await call("/items/42?token=x");
    assert.equal(statusCode, 200);
    assert.equal(span.name, "GET /items/:id");
    assert.equal(span.attributes["http.route"], "/items/:id");
    assert.equal(span.status.code, SpanStatusCode.UNSET);
  });

  for (const [url, status] of [
    ["/server", 500],
    ["/upstream", 502],
    ["/unavailable", 503],
  ] as const) {
    test(`a ${status} marks the span failed with one exception event`, async () => {
      const { statusCode, span } = await call(url);
      assert.equal(statusCode, status);
      assert.equal(span.status.code, SpanStatusCode.ERROR);
      assert.equal(span.events.filter((e) => e.name === "exception").length, 1);
    });
  }

  for (const [url, status] of [
    ["/client", 400],
    ["/limited", 429],
    ["/unique", 409],
  ] as const) {
    test(`a ${status} is the client's answer: no error status, no exception event`, async () => {
      const { statusCode, span } = await call(url);
      assert.equal(statusCode, status);
      assert.equal(span.status.code, SpanStatusCode.UNSET);
      assert.equal(span.events.length, 0);
    });
  }
});
