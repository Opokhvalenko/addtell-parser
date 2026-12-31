import { strict as assert } from "node:assert";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { closeTestApp, createTestApp, createTestAppWithEnv } from "./setup.js";

type Operation = {
  tags?: string[];
  summary?: string;
  responses: Record<
    string,
    { content?: Record<string, { schema?: { required?: string[] } }> } | undefined
  >;
};
type Spec = { tags?: Array<{ name: string }>; paths: Record<string, Record<string, Operation>> };

/** The codes each operation documents: the plan's responses table (feat/api-docs-tags, step 1). */
const EXPECTED: Record<string, number[]> = {
  "GET /health": [200, 503],
  "GET /health/db": [200, 503],
  "GET /api/health": [200, 503],
  "POST /api/auth/register": [201, 400, 409, 429, 503],
  "POST /api/auth/login": [200, 400, 401, 429, 503],
  "POST /api/auth/demo": [200, 400, 404, 429],
  "POST /api/auth/refresh": [200, 401, 403, 409, 429],
  "GET /api/auth/me": [200, 401, 429],
  "POST /api/auth/logout": [200, 403, 429],
  "GET /api/analytics/stats": [200, 400, 401, 429, 503],
  "GET /api/analytics/stats/export": [200, 400, 401, 429, 503],
  "GET /api/analytics/summary": [200, 400, 429, 503],
  "POST /api/analytics/events": [204, 400, 413, 429],
  "GET /api/bid": [200, 204, 400, 429],
  "GET /api/adserver/line-items": [200, 401, 429],
  "POST /api/adserver/line-items": [201, 400, 401, 404, 409, 429, 503],
  "PATCH /api/adserver/line-items/{id}": [200, 400, 401, 404, 429],
  "DELETE /api/adserver/line-items/{id}": [204, 400, 401, 404, 429],
  "GET /api/adserver/line-items/{id}/preview": [200, 401, 404, 429],
  "POST /api/ads/lineitems": [201, 400, 401, 404, 409, 413, 429, 503],
  "GET /api/creative-images/{key}": [200, 404, 429],
  "GET /api/feed": [200, 400, 429, 502],
  "GET /api/feed-images/{id}": [302, 404, 429],
  "GET /api/article/{id}": [200, 400, 404, 429, 502, 503],
  "GET /api/article": [200, 400, 401, 404, 429, 502, 503],
  "GET /create-lineitem": [200, 302, 429],
  "GET /api/analytics/saved-views": [200, 401, 429],
  "POST /api/analytics/saved-views": [201, 400, 401, 409, 429],
  "PUT /api/analytics/saved-views/{id}": [200, 400, 401, 404, 409, 429],
  "DELETE /api/analytics/saved-views/{id}": [204, 400, 401, 404, 429],
};

/** Health answers 503 with its own report, so its 503 is not the error body. */
const NOT_ERROR_BODY = new Set(["GET /health 503", "GET /health/db 503", "GET /api/health 503"]);

describe("API docs: tags, summaries and response codes", () => {
  let app: FastifyInstance;
  let operations: Array<[string, Operation]>;
  let topTags: Set<string>;

  before(async () => {
    app = await createTestApp();
    const spec = (await app.inject({ method: "GET", url: "/docs/json" })).json<Spec>();
    topTags = new Set((spec.tags ?? []).map((t) => t.name));
    operations = Object.entries(spec.paths).flatMap(([path, methods]) =>
      Object.entries(methods).map(([method, op]): [string, Operation] => [
        `${method.toUpperCase()} ${path}`,
        op,
      ]),
    );
  });
  after(() => closeTestApp(app));

  test("the documented operations are exactly the table's", () => {
    assert.deepEqual(operations.map(([name]) => name).sort(), Object.keys(EXPECTED).sort());
  });

  test("every operation has a summary and only tags from the top-level list", () => {
    assert.deepEqual([...topTags].sort(), ["adserver", "analytics", "auth", "feed", "health"]);
    for (const [name, op] of operations) {
      assert.ok(op.summary, `${name}: summary`);
      assert.ok(op.tags && op.tags.length > 0, `${name}: tags`);
      for (const tag of op.tags) assert.ok(topTags.has(tag), `${name}: tag ${tag}`);
    }
  });

  test("each operation documents exactly its codes from the table", () => {
    for (const [name, op] of operations) {
      const codes = Object.keys(op.responses)
        .map(Number)
        .sort((a, b) => a - b);
      assert.deepEqual(codes, EXPECTED[name], name);
    }
  });

  test("every error code has the error body { error, statusCode }", () => {
    for (const [name, op] of operations) {
      for (const [code, response] of Object.entries(op.responses)) {
        if (Number(code) < 400 || NOT_ERROR_BODY.has(`${name} ${code}`)) continue;
        const schema = response?.content?.["application/json"]?.schema;
        assert.deepEqual(schema?.required?.sort(), ["error", "statusCode"], `${name} ${code}`);
      }
    }
  });

  const find = (name: string): Operation => {
    const found = operations.find(([n]) => n === name);
    assert.ok(found, `${name} is documented`);
    return found[1];
  };

  test("the bid documents its 200 body field by field and a 204 without a body", () => {
    const bid = find("GET /api/bid");
    const required = bid.responses["200"]?.content?.["application/json"]?.schema?.required;
    assert.deepEqual(
      required?.sort(),
      ["adm", "adomain", "cpm", "cur", "h", "lineItemId", "ttl", "w"],
      "bid 200 required fields",
    );
    assert.equal(bid.responses["204"]?.content, undefined, "bid 204 has no body");
  });

  test("the form page and the image document their own media types", () => {
    const page = find("GET /create-lineitem");
    assert.deepEqual(Object.keys(page.responses["200"]?.content ?? {}), ["text/html"], "page 200");
    assert.equal(page.responses["302"]?.content, undefined, "page 302 has no body");
    const image = find("GET /api/creative-images/{key}");
    assert.deepEqual(Object.keys(image.responses["200"]?.content ?? {}), ["image/*"], "image 200");
  });
});

describe("API docs: the response schemas keep the error bodies whole", () => {
  test("a 400 still carries error and statusCode", async () => {
    const app = await createTestApp();
    try {
      const res = await app.inject({ method: "GET", url: "/api/bid?size=bad" });
      assert.equal(res.statusCode, 400);
      assert.deepEqual(Object.keys(res.json()).sort(), ["error", "statusCode"]);
    } finally {
      await closeTestApp(app);
    }
  });

  test("the shared 429 of the global limit still carries error and statusCode", async () => {
    const app = await createTestAppWithEnv({ RATE_LIMIT_MAX: "1" });
    try {
      const page = () => app.inject({ method: "GET", url: "/create-lineitem" });
      assert.equal((await page()).statusCode, 302);
      const res = await page();
      assert.equal(res.statusCode, 429);
      const body = res.json<{ error: string; statusCode: number }>();
      assert.deepEqual(Object.keys(body).sort(), ["error", "statusCode"]);
      assert.equal(body.statusCode, 429);
    } finally {
      await closeTestApp(app);
    }
  });
});
