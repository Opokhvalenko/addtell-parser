import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Redis } from "ioredis";
import { redisStatement } from "../src/telemetry/minimal.js";
import { REDIS_TEST_PASSWORD, REDIS_TEST_URL } from "./redis-test-url.js";

const BACKEND_ROOT = join(import.meta.dirname, "..");
const CHILD = "tests/fixtures/redis-span-child.ts";
const CHILD_TIMEOUT_MS = 30_000;
const SPAN_KIND_SERVER = 1;
const SPAN_KIND_CLIENT = 2;
const STATUS_ERROR = 2;
const KEY_PREFIX = "adtell:test:v1:tinybird:summary";

type Span = {
  name: string;
  id: string;
  traceId: string;
  kind: number;
  parentId: string | null;
  attributes: Record<string, unknown>;
  status: { code: number; message?: string };
  events: string[];
};

/** Runs the child with the console exporter; resolves with the request status and the spans. */
async function runChild(env: Record<string, string> = {}) {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--import", "./tests/test-env.mjs", CHILD],
    {
      cwd: BACKEND_ROOT,
      env: {
        ...process.env,
        OTEL_SDK_DISABLED: "false",
        OTEL_TRACES_EXPORTER: "console",
        OTEL_LOGS_EXPORTER: "none",
        OTEL_METRICS_EXPORTER: "none",
        // @fastify/autoload loads the .ts plugins only when told it runs under a TS loader
        FASTIFY_AUTOLOAD_TYPESCRIPT: "1",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), CHILD_TIMEOUT_MS);
  const [code] = (await once(child, "close")) as [number | null];
  clearTimeout(timer);
  assert.equal(code, 0, stderr);
  const status = Number(/^STATUS=(\d+)$/m.exec(stdout)?.[1]);
  const json = /^SPANS=(.*)$/m.exec(stdout)?.[1];
  assert.ok(json, `no spans printed: ${stdout} ${stderr}`);
  return { status, spans: JSON.parse(json) as Span[], raw: json };
}

const isRedisSpan = (span: Span) => span.attributes["db.system.name"] === "redis";

describe("Redis spans (spec 38)", () => {
  let redis: Redis;
  before(async () => {
    redis = new Redis(REDIS_TEST_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
    await redis.connect();
  });
  after(async () => {
    const keys = await redis.keys(`${KEY_PREFIX}:*`);
    if (keys.length > 0) await redis.del(...keys);
    await redis.quit();
  });

  test("a cache miss gives clean get and set CLIENT spans under the request's span", async () => {
    const keys = await redis.keys(`${KEY_PREFIX}:*`);
    if (keys.length > 0) await redis.del(...keys);

    const { status, spans, raw } = await runChild();
    assert.equal(status, 200);
    const server = spans.find((span) => span.kind === SPAN_KIND_SERVER);
    assert.ok(server, "the request has a server span");
    const redisSpans = spans.filter(isRedisSpan);
    assert.deepEqual(redisSpans.map((span) => span.name).sort(), ["get", "set"]);
    for (const span of redisSpans) {
      assert.equal(span.kind, SPAN_KIND_CLIENT);
      assert.equal(span.traceId, server.traceId);
      assert.equal(span.parentId, server.id, `${span.name} is a child of the request`);
      assert.equal(span.attributes["db.operation.name"], span.name);
      assert.equal("db.query.text" in span.attributes, false);
      assert.equal("db.statement" in span.attributes, false);
    }
    // Nothing of the key, the value or the password leaves in any span
    assert.ok(!raw.includes(REDIS_TEST_PASSWORD), "a span carries the password");
    assert.ok(!raw.includes("adtell:test:"), "a span carries a key");
    assert.ok(!raw.includes("pageViews"), "a span carries the cached value");
  });

  test("a command that times out gives an error span and the request still answers 200", async () => {
    const sockets = new Set<Socket>();
    const silent = createServer((socket) => sockets.add(socket));
    silent.listen(0, "127.0.0.1");
    await once(silent, "listening");
    const address = silent.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const { status, spans } = await runChild({ CHILD_REDIS_URL: `redis://127.0.0.1:${port}` });
      assert.equal(status, 200);
      const get = spans.find((span) => isRedisSpan(span) && span.name === "get");
      assert.ok(get, "the GET has a span");
      assert.equal(get.status.code, STATUS_ERROR);
      assert.equal(get.status.message, "Command timed out");
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => silent.close(() => resolve()));
    }
  });

  test("the recorded statement is the command name, never its arguments", () => {
    assert.equal(redisStatement("set"), "set");
    const withArgs = redisStatement as (name: string, args: unknown[]) => string;
    assert.equal(withArgs("set", ["adtell:test:key", '{"value":1}', "PX", 1000]), "set");
  });
});
