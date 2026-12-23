import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { checkDocsConfig, type DocsConfig, docsFlags } from "../src/config/docs.js";
import { loadConfig } from "../src/config/index.js";
import { errorOf, withEnv } from "./with-env.js";

const MESSAGE = "PUBLIC_URL must be the API's https URL in production while the API docs are on";
const DOCS_ON = { SWAGGER_ENABLE: "true", SWAGGER_UI: "true" };
const HTTPS_URL = "https://adtell-api.example";

type Row = [name: string, config: DocsConfig & { PUBLIC_URL?: string }];

describe("docsFlags", () => {
  for (const [name, cfg, expected] of [
    ["production, unset: off", { NODE_ENV: "production" }, { spec: false, ui: false }],
    ["development, unset: on", { NODE_ENV: "development" }, { spec: true, ui: true }],
    ["test, unset: on", { NODE_ENV: "test" }, { spec: true, ui: true }],
    [
      "production, both true: on",
      { NODE_ENV: "production", SWAGGER_ENABLE: "true", SWAGGER_UI: "TRUE" },
      { spec: true, ui: true },
    ],
    [
      "development, UI false: spec only",
      { NODE_ENV: "development", SWAGGER_UI: "false" },
      { spec: true, ui: false },
    ],
    [
      "development, spec false",
      { NODE_ENV: "development", SWAGGER_ENABLE: "false" },
      { spec: false, ui: true },
    ],
    [
      "development, empty: off",
      { NODE_ENV: "development", SWAGGER_UI: "" },
      { spec: true, ui: false },
    ],
    [
      "production, other value: off",
      { NODE_ENV: "production", SWAGGER_UI: "1" },
      { spec: false, ui: false },
    ],
  ] as const) {
    test(name, () => {
      assert.deepStrictEqual(docsFlags(cfg), expected);
    });
  }
});

describe("checkDocsConfig (ABE-R43)", () => {
  const refused: Row[] = [
    [
      "production, docs on, the default URL",
      { NODE_ENV: "production", ...DOCS_ON, PUBLIC_URL: "http://localhost:3000" },
    ],
    [
      "production, docs on, an http URL",
      { NODE_ENV: "production", ...DOCS_ON, PUBLIC_URL: "http://adtell-api.onrender.com" },
    ],
    ["production, docs on, no URL", { NODE_ENV: "production", ...DOCS_ON }],
    [
      "production, docs on, not a URL",
      { NODE_ENV: "production", ...DOCS_ON, PUBLIC_URL: "adtell-api" },
    ],
    [
      "production, only the UI flag set",
      { NODE_ENV: "production", SWAGGER_UI: "TRUE", PUBLIC_URL: "http://x.example" },
    ],
  ];
  for (const [name, config] of refused) {
    test(`${name}: refused`, () => {
      assert.equal(errorOf(() => checkDocsConfig(config)).message, MESSAGE);
    });
  }

  const accepted: Row[] = [
    [
      "production, docs on, an https URL",
      { NODE_ENV: "production", ...DOCS_ON, PUBLIC_URL: HTTPS_URL },
    ],
    [
      "production, only the UI flag set, an https URL",
      { NODE_ENV: "production", SWAGGER_UI: "true", PUBLIC_URL: HTTPS_URL },
    ],
    [
      "production, docs off (flags unset)",
      { NODE_ENV: "production", PUBLIC_URL: "http://localhost:3000" },
    ],
    [
      "production, spec on and UI off (nothing served)",
      { NODE_ENV: "production", SWAGGER_ENABLE: "true", PUBLIC_URL: "http://localhost:3000" },
    ],
    [
      "development, docs on, the default URL",
      { NODE_ENV: "development", PUBLIC_URL: "http://localhost:3000" },
    ],
    [
      "test, docs on, an http URL",
      { NODE_ENV: "test", ...DOCS_ON, PUBLIC_URL: "http://localhost:3000" },
    ],
  ];
  for (const [name, config] of accepted) {
    test(`${name}: accepted`, () => {
      assert.doesNotThrow(() => checkDocsConfig(config), name);
    });
  }
});

describe("docs settings at start", () => {
  // Production also needs Secure cookies and a TLS Redis (or none); those are not under test here
  const production = { NODE_ENV: "production", COOKIE_SECURE: "true", REDIS_URL: "", ...DOCS_ON };

  test("production with the docs on and an http PUBLIC_URL stops the start", () => {
    const error = errorOf(() =>
      withEnv({ ...production, PUBLIC_URL: "http://adtell-api.onrender.com" }, () => loadConfig()),
    );
    assert.equal(error.message, MESSAGE);
  });

  test("production with the docs on and an https PUBLIC_URL starts", () => {
    const config = withEnv({ ...production, PUBLIC_URL: HTTPS_URL }, () => loadConfig());
    assert.equal(config.PUBLIC_URL, HTTPS_URL);
  });
});
