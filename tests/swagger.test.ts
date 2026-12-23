import assert from "node:assert";
import { connect } from "node:net";
import { after, before, describe, test } from "node:test";
import Fastify, { type FastifyInstance, type RouteOptions } from "fastify";
import { serverOptions } from "../src/app.js";
import { accessCookieName } from "../src/modules/auth/session.js";
import swaggerPlugin, {
  mergeVary,
  publicRouteSecurity,
  SPEC_CACHE_CONTROL,
  SPEC_VARY,
  type SpecServerInput,
  specServerUrl,
} from "../src/plugins/swagger.plugin.js";
import { closeTestApp, createTestApp, createTestAppWithEnv } from "./setup.js";

type Operation = { security?: unknown[] };
type Server = { url: string; description: string };
type Spec = {
  info: Record<string, unknown>;
  servers: Server[];
  security: Record<string, unknown[]>[];
  components: { securitySchemes: Record<string, Record<string, unknown>> };
  paths: Record<string, Record<string, Operation>>;
};

// A real public address: documentation ranges count as internal and would be trusted as a proxy
const PUBLIC_IP = "8.8.8.8";
const INTERNAL_PROXY_IP = "10.0.0.7";
const SOCKET_TIMEOUT_MS = 5000;
const HEADER_END = "\r\n\r\n";
const servers = (url: string): Server[] => [{ url, description: "Server" }];

/**
 * Public routes whose own handler answers 401, so a guest's 401 there is not the guard:
 * refresh needs a refresh cookie (the guard and the handler both use reply.unauthorized()).
 */
const HANDLER_401 = new Set(["POST /api/auth/refresh"]);

function injectMethod(method: string): "GET" | "POST" | "PUT" | "PATCH" | "DELETE" {
  switch (method) {
    case "get":
      return "GET";
    case "post":
      return "POST";
    case "put":
      return "PUT";
    case "patch":
      return "PATCH";
    case "delete":
      return "DELETE";
    default:
      throw new Error(`unexpected method in the spec: ${method}`);
  }
}

describe("OpenAPI spec (ABE-R35)", () => {
  let app: FastifyInstance;

  before(async () => {
    app = await createTestApp();
  });

  after(async () => {
    await closeTestApp(app);
  });

  async function spec(
    remoteAddress = PUBLIC_IP,
    headers: Record<string, string> = {},
  ): Promise<Spec> {
    const res = await app.inject({ method: "GET", url: "/docs/json", remoteAddress, headers });
    assert.strictEqual(res.statusCode, 200);
    return res.json<Spec>();
  }

  test("describes the session cookie and the bearer header, either one is enough", async () => {
    const doc = await spec();
    const schemes = doc.components.securitySchemes;

    assert.deepStrictEqual(
      { type: schemes.cookieAuth?.type, in: schemes.cookieAuth?.in },
      { type: "apiKey", in: "cookie" },
    );
    assert.strictEqual(schemes.cookieAuth?.name, accessCookieName(app));
    assert.deepStrictEqual(
      { type: schemes.bearerAuth?.type, scheme: schemes.bearerAuth?.scheme },
      { type: "http", scheme: "bearer" },
    );
    assert.deepStrictEqual(doc.security, [{ cookieAuth: [] }, { bearerAuth: [] }]);
  });

  test("has no made-up contact", async () => {
    const doc = await spec();
    assert.strictEqual(doc.info.contact, undefined);
  });

  test("a public route needs no auth, a protected one keeps the global rule", async () => {
    const doc = await spec();

    assert.deepStrictEqual(doc.paths["/api/auth/login"]?.post?.security, []);
    assert.deepStrictEqual(doc.paths["/api/bid"]?.get?.security, []);

    const protectedOp = doc.paths["/api/adserver/line-items"]?.get;
    assert.ok(protectedOp, "the line items list is in the spec");
    assert.strictEqual(protectedOp.security, undefined);
  });

  test("a direct client cannot choose the server URL with x-forwarded-* headers", async () => {
    const doc = await spec(PUBLIC_IP, {
      host: "api.example.test",
      "x-forwarded-host": "evil.example",
      "x-forwarded-proto": "https",
    });
    assert.deepStrictEqual(doc.servers, servers("http://api.example.test"));
  });

  test("the server URL keeps the port of the Host header", async () => {
    const doc = await spec(PUBLIC_IP, { host: "localhost:3000" });
    assert.deepStrictEqual(doc.servers, servers("http://localhost:3000"));
  });

  test("the spec says it depends on the host headers, in JSON and in YAML", async () => {
    const json = await app.inject({
      method: "GET",
      url: "/docs/json",
      remoteAddress: PUBLIC_IP,
      headers: { origin: app.config.APP_ORIGIN ?? "" },
    });
    assert.strictEqual(json.headers["access-control-allow-origin"], app.config.APP_ORIGIN);
    // The CORS header stays: a shared cache must not mix up origins either
    for (const token of ["Origin", "Host", "X-Forwarded-Host", "X-Forwarded-Proto"]) {
      assert.match(String(json.headers.vary), new RegExp(`(^|, )${token}(,|$)`));
    }
    assert.strictEqual(json.headers["cache-control"], SPEC_CACHE_CONTROL);

    const yaml = await app.inject({
      method: "GET",
      url: "/docs/yaml",
      remoteAddress: PUBLIC_IP,
      headers: { host: "api.example.test", "x-forwarded-host": "evil.example" },
    });
    assert.strictEqual(yaml.statusCode, 200);
    assert.match(String(yaml.headers.vary), /(^|, )Host(,|$)/);
    assert.strictEqual(yaml.headers["cache-control"], SPEC_CACHE_CONTROL);
    assert.match(yaml.body, /http:\/\/api\.example\.test/);
    assert.doesNotMatch(yaml.body, /evil\.example/);
    assert.match(yaml.body, /cookieAuth/);
  });

  test("without a Host header the server URL falls back to PUBLIC_URL", async () => {
    // inject() always adds a Host, so this goes over a real socket: HTTP/1.0 may omit it
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    assert.ok(address !== null && typeof address === "object", "the server listens on TCP");
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = connect(address.port, "127.0.0.1", () => {
        socket.end(`GET /docs/json HTTP/1.0${HEADER_END}`);
      });
      socket.setTimeout(SOCKET_TIMEOUT_MS, () => socket.destroy(new Error("socket timeout")));
      let data = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        data += chunk;
      });
      socket.on("end", () => resolve(data));
      socket.on("error", reject);
    });

    const headerEnd = raw.indexOf(HEADER_END);
    assert.ok(headerEnd > 0, "the response has headers");
    assert.match(raw.slice(0, headerEnd), /^HTTP\/1\.\d 200/);
    const doc: Spec = JSON.parse(raw.slice(headerEnd + HEADER_END.length));
    assert.deepStrictEqual(doc.servers, servers(new URL(app.config.PUBLIC_URL).origin));
  });

  test("for every operation, the runtime guard agrees with the spec", async () => {
    const doc = await spec();
    const mismatches: string[] = [];
    let publicCount = 0;
    let protectedCount = 0;

    for (const [path, operations] of Object.entries(doc.paths)) {
      const url = path.replace(/\{[^}]+\}/g, "x");
      for (const [method, operation] of Object.entries(operations)) {
        const isPublic = Array.isArray(operation.security) && operation.security.length === 0;
        if (isPublic) publicCount++;
        else protectedCount++;
        const verb = injectMethod(method);
        const name = `${verb} ${path}`;
        if (HANDLER_401.has(name)) {
          if (!isPublic)
            mismatches.push(`${name}: listed as a public handler 401, spec says protected`);
          continue;
        }
        const hasBody = verb !== "GET" && verb !== "DELETE";
        const res = await app.inject({
          method: verb,
          url,
          remoteAddress: PUBLIC_IP,
          ...(hasBody ? { payload: {} } : {}),
        });
        if ((res.statusCode === 401) === isPublic) mismatches.push(`${name}: ${res.statusCode}`);
      }
    }

    assert.deepStrictEqual(mismatches, []);
    assert.ok(publicCount > 0 && protectedCount > 0, "both kinds are in the spec");
  });

  test("outside production a trusted internal proxy sets the server URL", async () => {
    const doc = await spec(INTERNAL_PROXY_IP, {
      host: "internal:10000",
      "x-forwarded-host": "adtell-api.example",
      "x-forwarded-proto": "https",
    });
    assert.deepStrictEqual(doc.servers, servers("https://adtell-api.example"));
  });
});

describe("publicRouteSecurity", () => {
  const route = (config: unknown) => ({ config }) as RouteOptions;

  test("a public route without a schema gets an empty security list", () => {
    const out = publicRouteSecurity({
      schema: undefined as never,
      url: "/x",
      route: route({ public: true }),
    });
    assert.deepStrictEqual(out, { schema: { security: [] }, url: "/x" });
  });

  test("a public route keeps the rest of its schema", () => {
    const schema = { tags: ["auth"] };
    const out = publicRouteSecurity({ schema, url: "/x", route: route({ public: true }) });
    assert.deepStrictEqual(out.schema, { tags: ["auth"], security: [] });
    assert.deepStrictEqual(schema, { tags: ["auth"] }, "the route schema is not changed");
  });

  for (const [name, config] of [
    ["no config", undefined],
    ["public: false", { public: false }],
    ['public: "true"', { public: "true" }],
  ] as const) {
    test(`${name} is passed through unchanged`, () => {
      const schema = { tags: ["x"] };
      const out = publicRouteSecurity({ schema, url: "/x", route: route(config) });
      assert.strictEqual(out.schema, schema);
      assert.strictEqual(out.url, "/x");
    });
  }
});

describe("cookie name in the spec", () => {
  test("follows JWT_COOKIE", async () => {
    const app = await createTestAppWithEnv({ JWT_COOKIE: "adtell_session" });
    try {
      const res = await app.inject({ method: "GET", url: "/docs/json" });
      const doc = res.json<Spec>();
      assert.strictEqual(doc.components.securitySchemes.cookieAuth?.name, "adtell_session");
    } finally {
      await closeTestApp(app);
    }
  });
});

describe("mergeVary", () => {
  for (const [name, existing, expected] of [
    ["nothing set", undefined, SPEC_VARY],
    ["empty", "", SPEC_VARY],
    ["CORS Origin kept", "Origin", `Origin, ${SPEC_VARY}`],
    ["an array of values", ["Origin", "Accept"], `Origin, Accept, ${SPEC_VARY}`],
    ["* stays *", "*", "*"],
  ] as const) {
    test(name, () => {
      assert.strictEqual(mergeVary(existing), expected);
    });
  }
});

describe("specServerUrl (ABE-R43)", () => {
  const publicUrl = "https://api.adtell.example/";
  const cases: [string, SpecServerInput, string][] = [
    [
      "production ignores a forwarded host",
      { isProd: true, publicUrl, host: "evil.example", protocol: "http" },
      "https://api.adtell.example",
    ],
    [
      "production drops the path of PUBLIC_URL",
      { isProd: true, publicUrl: "https://api.adtell.example/base", host: "", protocol: "http" },
      "https://api.adtell.example",
    ],
    [
      "production without a host",
      { isProd: true, publicUrl, host: "", protocol: "http" },
      "https://api.adtell.example",
    ],
    [
      "outside production the host is used, port kept",
      { isProd: false, publicUrl, host: "localhost:4000", protocol: "http" },
      "http://localhost:4000",
    ],
    [
      "outside production an empty host means PUBLIC_URL",
      { isProd: false, publicUrl, host: "", protocol: "http" },
      "https://api.adtell.example",
    ],
    [
      "a scheme without an origin is kept as it is",
      { isProd: false, publicUrl: "foo:bar", host: "", protocol: "http" },
      "foo:bar",
    ],
  ];
  for (const [name, input, expected] of cases) {
    test(name, () => {
      assert.strictEqual(specServerUrl(input), expected);
    });
  }
});

describe("server URL in production (ABE-R43)", () => {
  // The platform proxy is trusted and forwards the client's X-Forwarded-Host as it is
  const PROD_URL = "https://api.adtell.example";

  /**
   * Only the swagger plugin, in production: a full test app refuses production (it must use the
   * local test database). The plugin reads NODE_ENV, the SWAGGER flags, PUBLIC_URL, JWT_COOKIE
   * and RENDER_GIT_COMMIT.
   */
  async function prodDocsApp(publicUrl: string): Promise<FastifyInstance> {
    // The only cast here: the plugin and the trust callback read just these keys
    const config = {
      NODE_ENV: "production",
      SWAGGER_ENABLE: "true",
      SWAGGER_UI: "true",
      PUBLIC_URL: publicUrl,
      TRUST_PROXY_HOPS: 1,
      LOG_LEVEL: "silent",
    } as FastifyInstance["config"];
    const app = Fastify({ trustProxy: serverOptions(config).trustProxy, logger: false });
    app.decorate("config", config);
    await app.register(swaggerPlugin);
    await app.ready();
    return app;
  }

  async function served(
    app: FastifyInstance,
    url: "/docs/json" | "/docs/yaml",
    remoteAddress: string,
    headers: Record<string, string>,
  ): Promise<string> {
    const res = await app.inject({ method: "GET", url, remoteAddress, headers });
    assert.strictEqual(res.statusCode, 200, `${url} is served`);
    return res.body;
  }

  const forged = {
    host: "internal:10000",
    "x-forwarded-host": "evil.example",
    "x-forwarded-proto": "http",
  };

  test("a forwarded host from the trusted proxy does not set the URL, in JSON and in YAML", async () => {
    const app = await prodDocsApp(PROD_URL);
    try {
      const json = JSON.parse(await served(app, "/docs/json", INTERNAL_PROXY_IP, forged)) as Spec;
      assert.deepStrictEqual(json.servers, servers(PROD_URL));
      const yaml = await served(app, "/docs/yaml", INTERNAL_PROXY_IP, forged);
      assert.match(yaml, /https:\/\/api\.adtell\.example/, "the YAML names PUBLIC_URL");
      assert.doesNotMatch(yaml, /evil\.example/, "the YAML has no forwarded host");
    } finally {
      await app.close();
    }
  });

  test("a direct client's Host does not set the URL", async () => {
    const app = await prodDocsApp(PROD_URL);
    try {
      const body = await served(app, "/docs/json", PUBLIC_IP, { host: "other.example" });
      assert.deepStrictEqual((JSON.parse(body) as Spec).servers, servers(PROD_URL));
    } finally {
      await app.close();
    }
  });

  for (const publicUrl of [`${PROD_URL}/`, `${PROD_URL}/base/`]) {
    test(`PUBLIC_URL ${publicUrl} gives its origin`, async () => {
      const app = await prodDocsApp(publicUrl);
      try {
        const body = await served(app, "/docs/json", INTERNAL_PROXY_IP, forged);
        assert.deepStrictEqual((JSON.parse(body) as Spec).servers, servers(PROD_URL));
      } finally {
        await app.close();
      }
    });
  }
});
