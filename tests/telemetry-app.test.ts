import { strict as assert } from "node:assert";
import { hostname } from "node:os";
import { describe, test } from "node:test";
import { stopAfterStart } from "./fixtures/server-process.js";

/*
 * The whole server with console exporters, started the way Render starts it: what would reach
 * Grafana is printed next to the server's own JSON log, and must not carry the caller's data.
 */

const QUERY_SECRET = "secretq";
const QUERY_EMAIL = "a%40b.c";
const CLIENT_IP = "198.51.100.23";
const COOKIE_SECRET = "s3cr3tcookie";
const USER_AGENT = "probe-agent/1.0";
const LOGIN_EMAIL = "victim@example.com";
const SIGN_UP_EMAIL = `sign-up-${Date.now()}@example.com`;
const SIGN_UPS = 2;
const CREATED = 201;
const CONFLICT = 409;
const ORIGIN = "http://localhost:5173";
const CALLER = {
  "x-forwarded-for": CLIENT_IP,
  cookie: `token=${COOKIE_SECRET}`,
  "user-agent": USER_AGENT,
};

/**
 * Pino writes one JSON object per line; the console exporters print `util.inspect` blocks, one
 * per span or log record, each opening with `{` at the start of a line. The positive matches
 * below (span names, record bodies, trace ids) keep the "not in the output" checks honest: if
 * the exporters' format changed, they fail first.
 */
const PINO_LINE = /^\{"level":/;
const TRACE_ID = /traceId: '([0-9a-f]{32})'/;

/** A request read to the end, so the server's span has ended before the stop. */
async function read(url: string, init: RequestInit): Promise<void> {
  await (await fetch(url, init)).text();
}

describe("telemetry of the running server", () => {
  test("spans and log records carry routes and queries, never the caller's data", async () => {
    const { code, output } = await stopAfterStart(
      {
        NODE_ENV: "production",
        APP_ORIGIN: ORIGIN,
        OTEL_TRACES_EXPORTER: "console",
        OTEL_LOGS_EXPORTER: "console",
        OTEL_METRICS_EXPORTER: "none",
      },
      async (base) => {
        await read(`${base}/api/nope?token=${QUERY_SECRET}&email=${QUERY_EMAIL}`, {
          headers: CALLER,
        });
        await read(`${base}/health?token=${QUERY_SECRET}`, { headers: CALLER });
        await read(`${base}/health/db?token=${QUERY_SECRET}`, { headers: CALLER });
        // A sign-in that fails: Prisma looks the email up inside the request span
        await read(`${base}/api/auth/login?debug=${QUERY_SECRET}`, {
          method: "POST",
          headers: { ...CALLER, origin: ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({ email: LOGIN_EMAIL, password: "wrong-password-1" }),
        });
        // Two sign-ups with one email: the second is told it is taken (a 409, not a failure).
        // The test database has no unique index (no db push), so Prisma's own unique violation
        // is covered by tests/otel-plugin.test.ts and the sanitizer tests
        const statuses: number[] = [];
        for (let i = 0; i < SIGN_UPS; i += 1) {
          const res = await fetch(`${base}/api/auth/register`, {
            method: "POST",
            headers: { ...CALLER, origin: ORIGIN, "content-type": "application/json" },
            body: JSON.stringify({ email: SIGN_UP_EMAIL, password: "a-long-password-1" }),
          });
          await res.text();
          statuses.push(res.status);
        }
        assert.deepEqual(statuses, [CREATED, CONFLICT]);
      },
    );
    assert.equal(code, 0, output);

    const lines = output.split("\n");
    const exported = lines.filter((line) => !PINO_LINE.test(line)).join("\n");
    const serverLog = lines.filter((line) => PINO_LINE.test(line)).join("\n");

    // What is exported: request spans named after the route, Prisma children, the log records
    assert.match(exported, /name: 'POST \/api\/auth\/login'/);
    assert.match(exported, /name: 'prisma:client:operation'/);
    assert.match(exported, /'incoming request'/);
    assert.doesNotMatch(exported, /name: 'GET \/health(\/db)?'/);

    // One trace per request: its Prisma spans and its log records carry the request's trace id
    const blocks = exported.split(/\n(?=\{)/);
    const traceOf = (block: string): string | undefined => TRACE_ID.exec(block)?.[1];
    const login = blocks.find((b) => b.includes("name: 'POST /api/auth/login'"));
    const loginTrace = login && traceOf(login);
    assert.ok(loginTrace, "the login span has a trace id");
    const inLogin = blocks.filter((b) => traceOf(b) === loginTrace);
    assert.ok(inLogin.some((b) => b.includes("name: 'prisma:client:operation'")));
    assert.ok(inLogin.some((b) => b.includes("body: 'incoming request'")));

    const secrets = [QUERY_SECRET, QUERY_EMAIL, "a@b.c", CLIENT_IP, COOKIE_SECRET, USER_AGENT];
    secrets.push(LOGIN_EMAIL, SIGN_UP_EMAIL);
    for (const secret of secrets) {
      assert.equal(exported.includes(secret), false, `exported output has ${secret}`);
    }
    // The server's own address and machine details stay too
    for (const detail of ["127.0.0.1", "'server.port'", "'host.name'", "'process.pid'"]) {
      assert.equal(exported.includes(detail), false, `exported output has ${detail}`);
    }
    // Pino's own `hostname` and `pid` fields are in Render's log, not in the log records
    assert.ok(serverLog.includes(`"hostname":"${hostname()}"`), "the server log names the host");
    assert.equal(exported.includes(hostname()), false, "exported output names the host");
    assert.doesNotMatch(exported, /\b(hostname|pid): /);
    // Render's log keeps the client IP but not the query string
    assert.ok(serverLog.length > 0, "the server logged in JSON");
    assert.equal(serverLog.includes(QUERY_SECRET), false);
  });
});
