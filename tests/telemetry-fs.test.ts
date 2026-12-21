import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { FsInstrumentation } from "@opentelemetry/instrumentation-fs";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type SpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import {
  FS_AREA_ATTRIBUTE,
  FS_AREA_STATIC,
  FS_PROBES,
  FS_SCOPE,
  fsAreaOf,
  fsCreateHook,
  fsEndHook,
  isFsProbe,
} from "../src/telemetry/fs-filter.js";
import { FS_INSTRUMENTATION } from "../src/telemetry/minimal.js";
import { spanProcessorsFromEnv } from "../src/telemetry/pipeline.js";
import {
  FsSpanFilter,
  PrismaRootTraceFilter,
  SanitizingSpanExporter,
} from "../src/telemetry/sanitize.js";

const ROOT = join("/srv", "app", "public");
const CWD = join("/srv", "app");
const area = (...args: unknown[]) => fsAreaOf(args, ROOT, CWD);

describe("fsAreaOf (B9: which fs calls may become a span)", () => {
  const cases: Array<[string, unknown, string | null]> = [
    ["absolute file inside public/", join(ROOT, "assets", "a.css"), FS_AREA_STATIC],
    ["relative file inside public/", join("public", "assets", "a.css"), FS_AREA_STATIC],
    ["the public/ root itself", ROOT, FS_AREA_STATIC],
    ["sibling folder with the same prefix", join(CWD, "public-x", "a.css"), null],
    ["`..` out of public/", join(ROOT, "..", "src", "index.ts"), null],
    ["outside the app", join("/etc", "passwd"), null],
    ["node_modules under public/", join(ROOT, "node_modules", "x", "a.css"), null],
    ["node_modules elsewhere", join(CWD, "node_modules", "x", "public", "a.css"), null],
    ["file named like node_modules", join(ROOT, "node_modules.css"), FS_AREA_STATIC],
    ["folder ending in node_modules", join(ROOT, "x_node_modules", "a.css"), FS_AREA_STATIC],
    ["leaves and re-enters public/", join(ROOT, "..", "public", "a.css"), FS_AREA_STATIC],
    ["relative path out and back in", "public/../public/a.css", FS_AREA_STATIC],
    ["trailing slash on the root", `${ROOT}/`, FS_AREA_STATIC],
    ["double and dot segments", `${ROOT}//assets/./a.css`, FS_AREA_STATIC],
    ["Buffer with NUL", Buffer.from(`${join(ROOT, "a.css")}\0`), null],
    ["Uint8Array inside public/", new TextEncoder().encode(join(ROOT, "a.css")), FS_AREA_STATIC],
    ["file: URL with %00", new URL("file:///srv/app/public/a%00.css"), null],
    ["file: URL with %2f", new URL("file:///srv/app/public%2fa.css"), null],
    ["null", null, null],
    ["array", [join(ROOT, "a.css")], null],
    ["Buffer inside public/", Buffer.from(join(ROOT, "a.css")), FS_AREA_STATIC],
    ["Buffer outside", Buffer.from(join(CWD, "src", "a.ts")), null],
    ["file: URL inside public/", pathToFileURL(join(ROOT, "a.css")), FS_AREA_STATIC],
    ["file: URL outside", pathToFileURL(join(CWD, "src", "a.ts")), null],
    ["file: URL with a host", new URL("file://host/srv/app/public/a.css"), null],
    ["http URL", new URL("http://example.test/public/a.css"), null],
    ["file descriptor", 1, null],
    ["undefined", undefined, null],
    ["empty string", "", null],
    ["string with NUL", `${join(ROOT, "a.css")}\0`, null],
    ["object", { path: join(ROOT, "a.css") }, null],
  ];
  for (const [name, arg, expected] of cases) {
    test(name, () => assert.equal(area(arg, "utf8"), expected));
  }

  test("no arguments → null", () => assert.equal(area(), null));

  test("empty string is not a path even when cwd is inside public/", () => {
    assert.equal(fsAreaOf([""], ROOT, ROOT), null);
    assert.equal(fsAreaOf(["a.css"], ROOT, ROOT), FS_AREA_STATIC);
  });

  test("never throws: a throwing arguments getter or URL property gives null", () => {
    const args = {
      length: 1,
      get 0(): unknown {
        throw new Error("boom");
      },
    };
    const url = new URL("file:///srv/app/public/a.css");
    Object.defineProperty(url, "protocol", {
      get() {
        throw new Error("boom");
      },
    });
    assert.equal(fsAreaOf(args, ROOT, CWD), null);
    assert.equal(area(url), null);
  });

  test("a deploy folder named node_modules does not hide public/", () => {
    const root = join("/opt", "node_modules", "app", "public");
    assert.equal(fsAreaOf([join(root, "a.css")], root, root), FS_AREA_STATIC);
    assert.equal(fsAreaOf([join(root, "node_modules", "a.css")], root, root), null);
  });

  test("defaults to <cwd>/public", () => {
    assert.equal(fsAreaOf([join(process.cwd(), "public", "a.css")]), FS_AREA_STATIC);
    assert.equal(fsAreaOf([join(process.cwd(), "src", "index.ts")]), null);
  });
});

describe("isFsProbe (existence checks never become a span)", () => {
  // Names exactly as instrumentation-fs reports them (dist/constants.mjs, SYNC_FUNCTIONS)
  const sync: Record<string, string> = {
    access: "accessSync",
    exists: "existsSync",
    lstat: "lstatSync",
    opendir: "opendirSync",
    readdir: "readdirSync",
    readlink: "readlinkSync",
    realpath: "realpathSync",
    "realpath.native": "realpathSync.native",
    stat: "statSync",
  };
  for (const name of FS_PROBES) {
    test(`${name} and ${sync[name]} are probes`, () => {
      assert.equal(isFsProbe(name), true);
      assert.equal(isFsProbe(sync[name] ?? ""), true);
    });
  }
  test("every probe name exists in the library (instrumentation-fs dist/constants.mjs)", () => {
    // Not in the package exports, so read as text: a renamed function must fail here
    const entry = createRequire(import.meta.url).resolve("@opentelemetry/instrumentation-fs");
    const constants = readFileSync(join(dirname(entry), "constants.mjs"), "utf8");
    for (const name of Object.entries(sync).flat()) {
      assert.ok(constants.includes(`"${name}"`), `${name} not in the library`);
    }
  });
  test("the probe list is the agreed one", () => {
    assert.deepEqual([...FS_PROBES].sort(), [
      "access",
      "exists",
      "lstat",
      "opendir",
      "readdir",
      "readlink",
      "realpath",
      "realpath.native",
      "stat",
    ]);
  });
  for (const name of [
    "open",
    "readFile",
    "openSync",
    "readFileSync",
    "writeFile",
    "realpath.nativeSync",
    "statx",
    "Stat",
    "",
  ]) {
    test(`${name || "(empty)"} is not a probe`, () => assert.equal(isFsProbe(name), false));
  }
});

describe("fs hooks (B9)", () => {
  const span = () => {
    const set: Record<string, unknown> = {};
    return {
      set,
      setAttribute(key: string, value: unknown) {
        set[key] = value;
        return this;
      },
    };
  };

  test("createHook skips only calls whose first argument is not a path", () => {
    const hook = (...args: unknown[]) => fsCreateHook("readFile", { args });
    assert.equal(hook(join(ROOT, "a.css")), true);
    assert.equal(hook(join("/etc", "passwd")), true, "outside public/ is decided at export");
    assert.equal(hook(Buffer.from("/x")), true);
    assert.equal(hook(pathToFileURL("/x")), true);
    assert.equal(hook(3), false, "fd");
    assert.equal(hook({ fd: 3 }), false, "FileHandle");
    assert.equal(hook(), false);
    assert.equal(hook(""), false);
    assert.equal(hook(new URL("http://x/")), false, "a URL fs cannot open is not a path");
  });

  test("endHook labels a path in public/ and leaves others unlabelled", () => {
    const inside = span();
    fsEndHook("open", { args: [join(process.cwd(), "public", "a.css")], span: inside });
    assert.deepEqual(inside.set, { [FS_AREA_ATTRIBUTE]: FS_AREA_STATIC });
    const outside = span();
    fsEndHook("open", { args: [join(process.cwd(), "src", "a.ts")], span: outside });
    assert.deepEqual(outside.set, {});
  });

  test("the instrumentation config enables fs with our hooks inside requests only", () => {
    assert.deepEqual(FS_INSTRUMENTATION, {
      enabled: true,
      requireParentSpan: true,
      createHook: fsCreateHook,
      endHook: fsEndHook,
    });
  });
});

describe("FsSpanFilter (B9)", () => {
  function pipeline() {
    const memory = new InMemorySpanExporter();
    const ending: string[] = [];
    const inner = new SimpleSpanProcessor({ exporter: memory });
    const spy: SpanProcessor = {
      onStart: (s, c) => inner.onStart(s, c),
      onEnding: (s) => {
        ending.push(s.name);
      },
      onEnd: (s) => inner.onEnd(s),
      forceFlush: () => inner.forceFlush(),
      shutdown: () => inner.shutdown(),
    };
    const provider = new TracerProvider({ spanProcessors: [new FsSpanFilter(spy)] });
    const exported = async () => {
      await provider.forceFlush();
      return memory.getFinishedSpans().map((s) => s.name);
    };
    return { provider, ending, exported };
  }

  test("passes only labelled fs spans that are not existence checks", async () => {
    const { provider, ending, exported } = pipeline();
    const fsTracer = provider.getTracer(FS_SCOPE);
    const labelled = { attributes: { [FS_AREA_ATTRIBUTE]: FS_AREA_STATIC } };
    fsTracer.startSpan("fs open", labelled).end();
    fsTracer.startSpan("fs readFile").end();
    fsTracer.startSpan("fs stat", labelled).end();
    fsTracer.startSpan("fs statSync", labelled).end();
    fsTracer.startSpan("fs realpathSync.native", labelled).end();
    fsTracer.startSpan("fs open", { attributes: { [FS_AREA_ATTRIBUTE]: "other" } }).end();
    fsTracer.startSpan("open", labelled).end();
    const other = provider.getTracer("@opentelemetry/instrumentation-http");
    other.startSpan("GET /public/*").end();
    other.startSpan("fs stat").end();
    const passed = ["fs open", "GET /public/*", "fs stat"];
    assert.deepEqual(await exported(), passed);
    assert.deepEqual(ending, passed, "a dropped span skips onEnding too");
  });

  test("the exporter pipeline puts FsSpanFilter in front of the Prisma filter", () => {
    const [processor] = spanProcessorsFromEnv({ OTEL_TRACES_EXPORTER: "console" });
    assert.ok(processor instanceof FsSpanFilter);
    const inner = (processor as unknown as { inner: unknown }).inner;
    assert.ok(inner instanceof PrismaRootTraceFilter);
  });

  test("through the real FsInstrumentation only the public/ opens leave, path-free", async () => {
    // Two processors see the same spans: one unfiltered (what the library made), one as in
    // production (filter + sanitizer)
    const made = new InMemorySpanExporter();
    const left = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [
        new SimpleSpanProcessor({ exporter: made }),
        new FsSpanFilter(new SimpleSpanProcessor({ exporter: new SanitizingSpanExporter(left) })),
      ],
    });
    assert.ok(
      context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable()),
      "no other context manager is registered in this test process",
    );
    const instrumentation = new FsInstrumentation({ ...FS_INSTRUMENTATION, enabled: false });
    // FsSpanFilter recognises fs spans by this name: a renamed tracer would pass them all
    assert.equal(instrumentation.instrumentationName, FS_SCOPE);
    instrumentation.setTracerProvider(provider);
    instrumentation.enable();
    const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
    const file = join(process.cwd(), "public", "assets", "tw-embed.css");
    try {
      fs.statSync(file); // no parent span: nothing at all
      const parent = provider.getTracer("test").startSpan("GET /public/*");
      context.with(trace.setSpan(context.active(), parent), () => {
        fs.statSync(file);
        const fd = fs.openSync(file, "r");
        fs.readFileSync(fd); // createHook: an fd is not a path, so no span is made
        fs.closeSync(fd);
        // A probe inside public/ is labelled but never exported (EINVAL: not a symlink)
        assert.throws(() => fs.readlinkSync(file));
        // public/node_modules is not static: no label, so the read is dropped
        assert.throws(() =>
          fs.readFileSync(join(process.cwd(), "public", "node_modules", "x", "a.css")),
        );
        fs.readFileSync(join(process.cwd(), "package.json"));
        assert.throws(() => fs.openSync(join(process.cwd(), "public", "nope.css"), "r"));
      });
      parent.end();
      await provider.forceFlush();
      const fsMade = made.getFinishedSpans().filter((span) => span.name.startsWith("fs "));
      assert.deepEqual(
        fsMade.map((span) => [span.name, span.attributes[FS_AREA_ATTRIBUTE] ?? null]),
        [
          ["fs statSync", FS_AREA_STATIC],
          ["fs openSync", FS_AREA_STATIC],
          ["fs readlinkSync", FS_AREA_STATIC],
          ["fs readFileSync", null],
          ["fs readFileSync", null],
          ["fs openSync", FS_AREA_STATIC],
        ],
      );
      const exported = left.getFinishedSpans();
      assert.deepEqual(
        exported.map((span) => span.name),
        ["fs openSync", "fs openSync", "GET /public/*"],
      );
      // The failed open is labelled and exported (send stats first, so a missing file never
      // gets this far in a request); the sanitizer cuts the path from its status and event
      const failed = exported[1];
      assert.equal(failed?.status.code, SpanStatusCode.ERROR);
      const text = JSON.stringify([failed?.status, failed?.events, failed?.attributes]);
      assert.ok(text.includes("(message removed)"), text);
      assert.ok(!text.includes("nope") && !text.includes("public"), text);
    } finally {
      instrumentation.disable();
      context.disable();
      await provider.shutdown();
    }
  });
});

const BACKEND_ROOT = join(import.meta.dirname, "..");
const CHILD = "tests/fixtures/fs-span-child.ts";
const CHILD_TIMEOUT_MS = 60_000;
const SPAN_KIND_SERVER = 1;

type ChildSpan = {
  name: string;
  id: string;
  traceId: string;
  kind: number;
  parentId: string | null;
  scope: string;
  attributes: Record<string, unknown>;
  status: { code: number; message?: string };
  events: Array<{ name: string; attributes?: Record<string, unknown> }>;
};
type Scenario = { status: number; spans: ChildSpan[] };
type ChildResult = {
  startup: ChildSpan[];
  plain: Scenario;
  range: Scenario;
  notModified: Scenario;
  head: Scenario;
  missing: Scenario;
  directory: Scenario;
  traversal: Scenario;
  ssr: Scenario;
};

/** Runs the real app with the console exporter (fixture above); resolves with its spans. */
async function runChild(): Promise<{ result: ChildResult; raw: string }> {
  const dir = mkdtempSync(join(tmpdir(), "adtell-fs-spans-"));
  const out = join(dir, "spans.json");
  try {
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
          FS_CHILD_OUT: out,
        },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), CHILD_TIMEOUT_MS);
    const [code] = (await once(child, "close")) as [number | null];
    clearTimeout(timer);
    assert.equal(code, 0, stderr);
    const raw = readFileSync(out, "utf8");
    return { result: JSON.parse(raw) as ChildResult, raw };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const fsSpans = (spans: ChildSpan[]) => spans.filter((span) => span.scope === FS_SCOPE);

describe("fs spans of the real app (B9 S1, S2)", () => {
  let result: ChildResult;
  let raw: string;

  before(async () => {
    ({ result, raw } = await runChild());
  });

  test("S1: a static file gives exactly one `fs open` under the request, labelled static", () => {
    const { status, spans } = result.plain;
    assert.equal(status, 200);
    const server = spans.find((span) => span.kind === SPAN_KIND_SERVER);
    assert.ok(server, "the request has a server span");
    const files = fsSpans(spans);
    assert.deepEqual(
      files.map((span) => span.name),
      ["fs open"],
      "stat and readdir are dropped",
    );
    const [open] = files;
    assert.equal(open?.traceId, server.traceId);
    assert.equal(open?.parentId, server.id, "the open is a child of the request span");
    assert.deepEqual(open?.attributes, { [FS_AREA_ATTRIBUTE]: FS_AREA_STATIC });
  });

  test("S1: a range request also gives one `fs open`", () => {
    assert.equal(result.range.status, 206);
    assert.deepEqual(
      fsSpans(result.range.spans).map((span) => span.name),
      ["fs open"],
    );
  });

  for (const [name, status] of [
    ["notModified", 304],
    ["head", 200],
    ["missing", 404],
    ["directory", 403],
    ["traversal", 404],
  ] as const) {
    test(`S1: ${name} answers ${status} with no fs span (send opens no file)`, () => {
      const scenario = result[name];
      assert.equal(scenario.status, status);
      assert.ok(
        scenario.spans.some((span) => span.kind === SPAN_KIND_SERVER),
        "the request itself is traced",
      );
      assert.deepEqual(fsSpans(scenario.spans), []);
    });
  }

  test("S1: no exported span carries a requested file name", () => {
    for (const text of ["tw-embed", "nope", "..%2f", "/public/assets"]) {
      assert.ok(!raw.includes(text), `a span carries "${text}"`);
    }
  });

  test("S2: start-up and the SSR form page give no fs span", () => {
    assert.deepEqual(fsSpans(result.startup), []);
    assert.equal(result.ssr.status, 302);
    assert.ok(result.ssr.spans.some((span) => span.kind === SPAN_KIND_SERVER));
    assert.deepEqual(fsSpans(result.ssr.spans), []);
  });
});
