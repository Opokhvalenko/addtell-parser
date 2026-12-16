import assert from "node:assert";
import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { closeTestApp, createTestApp } from "./setup.js";

describe("Plugins Tests", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestApp();
  });

  afterEach(async () => {
    await closeTestApp(app);
  });

  test("Health Plugin - should register health endpoints", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/health",
    });

    assert.strictEqual(response.statusCode, 200);
    const body = JSON.parse(response.body);
    assert.strictEqual(body.status, "ok");
  });

  test("JWT Plugin - should register JWT decorators", async () => {
    assert.ok(app.jwt);
    assert.ok(typeof app.jwt.sign === "function");
    assert.ok(typeof app.jwt.verify === "function");
  });

  test("CORS Plugin - should handle preflight requests", async () => {
    const response = await app.inject({
      method: "OPTIONS",
      url: "/api/feed",
      headers: {
        Origin: "http://localhost:5173",
        "Access-Control-Request-Method": "GET",
      },
    });

    assert.strictEqual(response.statusCode, 204);
    assert.ok(response.headers["access-control-allow-origin"]);
  });

  test("Cookie Plugin - parses a cookie header", () => {
    assert.deepStrictEqual(
      { ...app.parseCookie("test=value; another=test") },
      {
        test: "value",
        another: "test",
      },
    );
  });

  test("Auth guard - rejects an unauthenticated line-item upload", async () => {
    const response = await app.inject({ method: "POST", url: "/api/ads/lineitems" });

    assert.strictEqual(response.statusCode, 401);
  });

  test("Static Plugin - serves a tracked public asset", async () => {
    const response = await app.inject({ method: "GET", url: "/public/assets/tw-embed.css" });

    assert.strictEqual(response.statusCode, 200);
    assert.match(String(response.headers["content-type"]), /^text\/css/);
  });

  test("Static Plugin - serves a file written after startup", async () => {
    const name = `runtime-${randomUUID()}.txt`;
    const file = path.join(process.cwd(), "public", "assets", name);
    try {
      await writeFile(file, "written at runtime");
      const response = await app.inject({ method: "GET", url: `/public/assets/${name}` });

      assert.strictEqual(response.statusCode, 200);
      assert.strictEqual(response.body, "written at runtime");
    } finally {
      await rm(file, { force: true });
    }
  });

  // A plain "../" is collapsed by the URL parser before routing, so only encoded separators reach
  // the static handler. A directory without an index is refused rather than listed; 403 is what
  // @fastify/static 10.x returns, so a major upgrade (11.x) may need this status re-checked.
  for (const { url, status } of [
    { url: "/public/assets/does-not-exist.css", status: 404 },
    { url: "/public/%2e%2e%2fpackage.json", status: 404 },
    { url: "/public/..%2fpackage.json", status: 404 },
    { url: "/public/assets/%2e%2e%2f%2e%2e%2fpackage.json", status: 404 },
    { url: "/public/assets/", status: 403 },
  ]) {
    test(`Static Plugin - refuses ${url} with ${status}`, async () => {
      const response = await app.inject({ method: "GET", url });

      assert.strictEqual(response.statusCode, status);
      for (const packageJsonKey of ['"lint-staged"', '"tw:embed"']) {
        assert.ok(!response.body.includes(packageJsonKey), "package.json content leaked");
      }
    });
  }

  test("Swagger Plugin - should serve API documentation", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/docs",
    });

    assert.strictEqual(response.statusCode, 200);
    assert.ok(response.body.includes("swagger"));
  });

  test("Swagger Plugin - should serve OpenAPI JSON", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/docs/json",
    });

    assert.strictEqual(response.statusCode, 200);
    const body = JSON.parse(response.body);
    assert.ok(body.openapi);
    assert.ok(body.info);
  });

  test("Error Handling Plugin - should handle 404 errors", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/nonexistent",
    });

    assert.strictEqual(response.statusCode, 404);
    const body = JSON.parse(response.body);
    assert.strictEqual(body.statusCode, 404);
  });

  test("Prisma Plugin - should connect to database", async () => {
    // createTestApp wiped the collection, so a real round trip returns 0
    assert.strictEqual(await app.prisma.user.count(), 0);
  });

  test("AJV Formats Plugin - rejects a value that is not a URI", async () => {
    const response = await app.inject({ method: "GET", url: "/api/feed?url=not-a-url" });

    assert.strictEqual(response.statusCode, 400);
    // The format check itself, not some other validation error
    assert.match(response.json().error, /must match format "uri"/);
  });
});
