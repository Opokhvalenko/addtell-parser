import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { describe, test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const CHILD = "tests/fixtures/telemetry-child.ts";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
/** Console exporters only: nothing leaves the machine. */
const CONSOLE_EXPORT = {
  OTEL_TRACES_EXPORTER: "console",
  OTEL_LOGS_EXPORTER: "none",
  OTEL_METRICS_EXPORTER: "none",
};

async function child(env: Record<string, string>): Promise<string> {
  const { stdout, stderr } = await run(process.execPath, ["--import", "tsx", CHILD], {
    cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "production", ...env },
    timeout: 30_000,
  });
  return `${stdout}\n${stderr}`;
}

const count = (text: string, part: string): number => text.split(part).length - 1;

function resourceOf(out: string): Record<string, unknown> {
  const line = out.split("\n").find((l) => l.startsWith("RESOURCE="));
  assert.ok(line, "the child prints its resource");
  const parsed: unknown = JSON.parse(line.slice("RESOURCE=".length));
  assert.ok(parsed !== null && typeof parsed === "object", "the span has a resource");
  return parsed as Record<string, unknown>;
}

/** Resource attributes that describe the machine or the process: none of them may leave it. */
const HOST_AND_PROCESS_PREFIXES = ["host.", "os.", "process."];

describe("telemetry start", () => {
  test("without OTEL settings nothing starts and spans are not recorded", async () => {
    const out = await child({});
    assert.match(out, /RECORDING=false/);
    assert.equal(count(out, "child-probe-span"), 0);
  });

  test("OTEL_SDK_DISABLED wins over a configured exporter", async () => {
    const out = await child({ ...CONSOLE_EXPORT, OTEL_SDK_DISABLED: "true" });
    assert.match(out, /RECORDING=false/);
  });

  test("started twice, the SDK runs once and exports each span once", async () => {
    // OTel reports a second global registration through its diag logger
    const out = await child({ ...CONSOLE_EXPORT, OTEL_LOG_LEVEL: "warn" });
    assert.match(out, /RECORDING=true/);
    assert.doesNotMatch(out, /duplicate registration/i);
    assert.equal(count(out, "name: 'child-probe-span'"), 1);
  });

  test("an outgoing call is exported with scheme and host only", async () => {
    // Served here, where telemetry is off: only the child's CLIENT span reaches the output
    const seen: string[] = [];
    const upstream = createServer((req, res) => {
      seen.push(req.url ?? "");
      res.end("ok");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const out = await child({
        ...CONSOLE_EXPORT,
        CHILD_OUTGOING_URL: `http://127.0.0.1:${port}/people/jane-doe?token=out-secret`,
      });
      assert.deepEqual(seen, ["/people/jane-doe?token=out-secret"], "the call was made");
      // An IP host is replaced and the port dropped: only the scheme is left of this URL
      assert.match(out, /'url\.full': 'http:\/\/\(ip\)'/);
      assert.doesNotMatch(out, /jane-doe|out-secret|127\.0\.0\.1/);
      // Not a search for the port number: it could turn up inside a timestamp or an id
      assert.doesNotMatch(out, /'server\.port'/);
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  test("the resource names the service, the deployed commit and the environment", async () => {
    const out = await child({
      ...CONSOLE_EXPORT,
      RENDER_GIT_COMMIT: COMMIT,
      OTEL_SERVICE_NAME: "adtell-api-test",
    });
    const resource = resourceOf(out);
    assert.equal(resource["service.name"], "adtell-api-test");
    assert.equal(resource["service.version"], "0123456");
    assert.equal(resource["deployment.environment.name"], "production");
  });

  test("the resource has no host, OS or process details, even when the env asks for them", async () => {
    const out = await child({ ...CONSOLE_EXPORT, OTEL_NODE_RESOURCE_DETECTORS: "all" });
    const keys = Object.keys(resourceOf(out));
    const leaked = keys.filter((k) => HOST_AND_PROCESS_PREFIXES.some((p) => k.startsWith(p)));
    assert.deepEqual(leaked, []);
    assert.ok(keys.includes("service.instance.id"), "instances stay apart without the host name");
  });

  test("without a commit the version is dev, the same as /health", async () => {
    const out = await child(CONSOLE_EXPORT);
    const resource = resourceOf(out);
    assert.equal(resource["service.version"], "dev");
    assert.equal(resource["service.name"], "adtell-api");
  });
});
