import { strict as assert } from "node:assert";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { serverOptions } from "../src/app.js";
import { loadConfig } from "../src/config/index.js";
import { EnvSchema } from "../src/config/schema.js";
import { analyticsEventTtl, impressionTtl, ttlIndexSpecs } from "../src/utils/mongo-ttl.js";
import { closeTestApp, createTestApp, createTestAppWithEnv } from "./setup.js";

const run = promisify(execFile);
const BACKEND_ROOT = join(import.meta.dirname, "..");
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const POLL_MS = 200;

/** Runs `node --import tsx <args>` in the backend folder; resolves with exit code and output. */
async function node(args: string[], env: Record<string, string>) {
  try {
    const { stdout, stderr } = await run(process.execPath, ["--import", "tsx", ...args], {
      cwd: BACKEND_ROOT,
      env: { PATH: process.env.PATH ?? "", ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (error: unknown) {
    const field = (name: string) =>
      error instanceof Error && name in error
        ? (error as unknown as Record<string, unknown>)[name]
        : undefined;
    const code = field("code");
    const text = (value: unknown) => (typeof value === "string" ? value : "");
    return {
      code: typeof code === "number" ? code : -1,
      stdout: text(field("stdout")),
      stderr: text(field("stderr")),
    };
  }
}

describe("config loading", () => {
  test("a value only in .env reaches the options fixed before the app is built", async () => {
    const dir = await mkdtemp(join(tmpdir(), "adtell-env-"));
    const cwd = process.cwd();
    const previous = process.env.TRUST_PROXY_HOPS;
    delete process.env.TRUST_PROXY_HOPS;
    try {
      await writeFile(join(dir, ".env"), "TRUST_PROXY_HOPS=2\n");
      process.chdir(dir);
      const config = loadConfig();
      assert.equal(config.TRUST_PROXY_HOPS, 2);
      // buildApp passes these options to Fastify: the second private hop is trusted only with 2
      const { trustProxy } = serverOptions(config);
      assert.equal(trustProxy("10.0.0.2", 1), true);
      assert.equal(trustProxy("10.0.0.3", 2), false);
      const oneHop = serverOptions({ ...config, TRUST_PROXY_HOPS: 1 });
      assert.equal(oneHop.trustProxy("10.0.0.2", 1), false);
    } finally {
      process.chdir(cwd);
      if (previous === undefined) delete process.env.TRUST_PROXY_HOPS;
      else process.env.TRUST_PROXY_HOPS = previous;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test(".env.example documents every schema variable and only those", async () => {
    const text = await readFile(join(BACKEND_ROOT, ".env.example"), "utf8");
    const known = new Set(Object.keys(EnvSchema.properties));
    const set = new Set<string>();
    for (const line of text.split("\n")) {
      // Active lines and commented examples (`# NAME=`) both document a variable
      const match = /^(#\s*)?([A-Z][A-Z0-9_]*)=/.exec(line);
      if (!match?.[2]) continue;
      const name = match[2];
      // Telemetry starts before the config and reads its own variables
      if (!name.startsWith("OTEL_")) assert.ok(known.has(name), `${name} is not in EnvSchema`);
      if (!match[1]) set.add(name);
    }
    for (const name of EnvSchema.required) assert.ok(set.has(name), `${name} missing`);
    const documented = new Set(
      [...text.matchAll(/^(?:#\s*)?([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1]),
    );
    for (const name of known) assert.ok(documented.has(name), `${name} is not in .env.example`);
  });

  test("a malformed RENDER_GIT_COMMIT stops the start", async () => {
    await assert.rejects(
      createTestAppWithEnv({ RENDER_GIT_COMMIT: "<script>" }),
      /RENDER_GIT_COMMIT/,
    );
  });

  describe("analytics ingest bounds (ABE-R33)", () => {
    const { properties } = EnvSchema;

    test("defaults: 8 days of events, 600 a minute, at most 100 000 stored", () => {
      assert.equal(properties.ANALYTICS_RETENTION_DAYS.default, 8);
      assert.equal(properties.ANALYTICS_GLOBAL_EVENTS_PER_MINUTE.default, 600);
      assert.equal(properties.ANALYTICS_MAX_STORED_EVENTS.default, 100000);
    });

    for (const [name, value] of [
      ["ANALYTICS_RETENTION_DAYS", "0"],
      ["ANALYTICS_RETENTION_DAYS", "31"],
      ["ANALYTICS_GLOBAL_EVENTS_PER_MINUTE", "0"],
      ["ANALYTICS_GLOBAL_EVENTS_PER_MINUTE", "100001"],
      ["ANALYTICS_MAX_STORED_EVENTS", "0"],
      ["ANALYTICS_MAX_STORED_EVENTS", "150001"],
    ] as const) {
      test(`${name}=${value} stops the start`, async () => {
        await assert.rejects(createTestAppWithEnv({ [name]: value }), new RegExp(name));
      });
    }

    test("the highest allowed values start", async () => {
      const app = await createTestAppWithEnv({
        ANALYTICS_RETENTION_DAYS: "30",
        ANALYTICS_GLOBAL_EVENTS_PER_MINUTE: "100000",
        ANALYTICS_MAX_STORED_EVENTS: "150000",
      });
      await closeTestApp(app);
    });
  });
});

describe("/health version", () => {
  let app: FastifyInstance | undefined;
  after(async () => {
    if (app) await closeTestApp(app);
  });

  test("shows the deployed commit as a short SHA", async () => {
    app = await createTestAppWithEnv({ RENDER_GIT_COMMIT: COMMIT });
    const res = await app.inject({ method: "GET", url: "/api/health" });
    assert.equal(res.json().version, COMMIT.slice(0, 7));
    await closeTestApp(app);
    app = undefined;
  });

  test('is "dev" without a commit', async () => {
    app = await createTestApp();
    const res = await app.inject({ method: "GET", url: "/health" });
    assert.equal(res.json().version, "dev");
  });
});

describe("signal handlers", () => {
  test("importing the app registers none (src/index.ts owns shutdown)", async () => {
    const res = await node(
      [
        "--input-type=module",
        "-e",
        'await import("./src/app.ts"); process.stdout.write(String(process.listeners("SIGTERM").length + process.listeners("SIGINT").length))',
      ],
      { OTEL_SDK_DISABLED: "true" },
    );
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout, "0");
  });

  test("the server process closes once on SIGTERM and exits 0", async () => {
    // PORT must be >= 1 in the schema: take a free port from the OS
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
      cwd: BACKEND_ROOT,
      env: {
        PATH: process.env.PATH ?? "",
        NODE_ENV: "test",
        DATABASE_URL: process.env.DATABASE_URL ?? "",
        JWT_SECRET: process.env.JWT_SECRET ?? "",
        COOKIE_SECRET: process.env.COOKIE_SECRET ?? "",
        PORT: String(port),
        HOST: "127.0.0.1",
        LOG_LEVEL: "info",
        CRON_ENABLE: "false",
        OTEL_SDK_DISABLED: "true",
        // @fastify/autoload loads the .ts plugins only when told it runs under a TS loader
        FASTIFY_AUTOLOAD_TYPESCRIPT: "1",
      },
    });
    let output = "";
    const collect = (chunk: Buffer) => {
      output += chunk.toString();
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
    let exitedEarly = false;
    void exited.then(() => {
      exitedEarly = true;
    });
    try {
      // Up when /health answers (the pretty log transport flushes "server started" late)
      for (;;) {
        if (exitedEarly) assert.fail(`exited before start:\n${output}`);
        const ok = await fetch(`http://127.0.0.1:${port}/health`).then(
          (res) => res.ok,
          () => false,
        );
        if (ok) break;
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
      child.kill("SIGTERM");
      assert.equal(await exited, 0, output);
      assert.equal(output.split("shutting down").length - 1, 1, output);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });

  test("building the app adds none", async () => {
    const before = process.listeners("SIGTERM").length;
    const app = await createTestApp();
    try {
      assert.equal(process.listeners("SIGTERM").length, before);
    } finally {
      await closeTestApp(app);
    }
  });
});

describe("TTL indexes", () => {
  const config = {
    FREQUENCY_WINDOW_HOURS: 2,
    ANALYTICS_RETENTION_DAYS: 3,
    ANALYTICS_STORE: "mongo",
  } as const;

  test("specs take their expiry from the config", () => {
    assert.deepEqual(
      ttlIndexSpecs(config).map((s) => [s.collection, s.field, s.seconds]),
      [
        ["Impression", "at", 7200],
        ["AnalyticsEvent", "ts", 259200],
        ["RefreshToken", "expiresAt", 1],
      ],
    );
    assert.deepEqual(impressionTtl(config).seconds, 7200);
    assert.deepEqual(analyticsEventTtl(config).seconds, 259200);
  });

  test("analytics events get no index when they are not stored in Mongo", () => {
    const names = ttlIndexSpecs({ ...config, ANALYTICS_STORE: "clickhouse" }).map(
      (s) => s.collection,
    );
    assert.deepEqual(names, ["Impression", "RefreshToken"]);
  });

  describe("npm run db:push restores them", () => {
    let app: FastifyInstance;
    const SCRIPT = "scripts/ensure-ttl-indexes.ts";
    const DB_PUSH = "scripts/db-push.ts";
    // No JWT or cookie secrets: restoring indexes needs only the database and the TTL settings
    const scriptEnv = () => ({
      DATABASE_URL: process.env.DATABASE_URL ?? "",
      ANALYTICS_STORE: "mongo",
      FREQUENCY_WINDOW_HOURS: "24",
      ANALYTICS_RETENTION_DAYS: "30",
    });
    const ttlOf = async (collection: string, name: string) => {
      const res = (await app.prisma.$runCommandRaw({ listIndexes: collection })) as {
        cursor: { firstBatch: Array<{ name: string; expireAfterSeconds?: number }> };
      };
      return res.cursor.firstBatch.find((i) => i.name === name)?.expireAfterSeconds;
    };

    before(async () => {
      app = await createTestApp();
    });
    after(async () => {
      await closeTestApp(app);
    });

    for (const script of [SCRIPT, DB_PUSH]) {
      test(`${script} refuses a remote database without --yes before any change`, async () => {
        const res = await node([script], {
          ...scriptEnv(),
          DATABASE_URL: "mongodb+srv://user:pass@cluster.invalid/adtell",
        });
        assert.equal(res.code, 1, res.stderr);
        assert.match(res.stderr, /not local; run again with --yes/);
        // Nothing ran: `prisma db push` would have printed its schema and datasource lines
        assert.equal(res.stdout, "");
      });
    }

    for (const name of ["ANALYTICS_RETENTION_DAYS", "FREQUENCY_WINDOW_HOURS"]) {
      test(`db:push stops on ${name}=0 before prisma db push drops the indexes`, async () => {
        const res = await node([DB_PUSH], { ...scriptEnv(), [name]: "0" });
        assert.notEqual(res.code, 0);
        assert.match(res.stderr, new RegExp(name));
        assert.equal(res.stdout, "");
      });
    }

    test("after the indexes are dropped (as prisma db push does)", async () => {
      const expected = [
        ["Impression", "at_ttl", 24 * 3600],
        ["AnalyticsEvent", "ts_ttl", 30 * 86400],
        ["RefreshToken", "expiresAt_ttl", 1],
      ] as const;
      for (const [collection, name] of expected) {
        await app.prisma
          .$runCommandRaw({ dropIndexes: collection, index: name })
          .catch(() => undefined);
        assert.equal(await ttlOf(collection, name), undefined, `${name} still there`);
      }

      const res = await node([SCRIPT], scriptEnv());
      assert.equal(res.code, 0, res.stderr);

      for (const [collection, name, seconds] of expected) {
        assert.equal(await ttlOf(collection, name), seconds, `${collection}.${name}`);
      }
    });
  });
});
