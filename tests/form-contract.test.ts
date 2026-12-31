import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { runInNewContext, Script } from "node:vm";
import { Value } from "@sinclair/typebox/value";
import type { FastifyInstance } from "fastify";
import { MAX_CREATIVE_SIDE_PX } from "../src/modules/adserver/creative.js";
import { formToBody } from "../src/modules/adserver/routes.js";
import {
  GEO_CODE_PATTERN,
  lineItemBodySchema,
  SIZE_PATTERN,
} from "../src/modules/adserver/schemas.js";
import { MAX_SIZES_FIELD_LENGTH, validateCpm } from "../src/modules/adserver/utils/validate.js";
import { multipart, PNG_1X1, pngOfSides } from "./multipart.js";
import { closeTestApp, createTestApp } from "./setup.js";

/**
 * The create-ad form checks its fields in the browser and turns the server's 400 texts into
 * field messages. Both live in the template's inline script; these tests read them from there
 * and hold them to the server: the same limits, and every 400 the server sends for a field
 * lands under that field.
 */
const TEMPLATE = readFileSync(
  new URL("../src/modules/adserver/ssr/templates/create-lineitem.html", import.meta.url),
  "utf8",
);

/** The script between `/* <name>:start` and `/* <name>:end *\/`. */
function blockSource(name: string): string {
  const start = TEMPLATE.indexOf(`/* ${name}:start`);
  const end = TEMPLATE.indexOf(`/* ${name}:end */`);
  assert.ok(start >= 0 && end > start, `the template marks the ${name} block`);
  return TEMPLATE.slice(start, end);
}

/**
 * Runs these blocks of the form script, in order, and returns the named constants. `sandbox`
 * gives the blocks the page globals they use (`document`, `themeRoot`, …).
 */
function scriptBlock<T>(blocks: string[], names: string[], sandbox: object = {}): T {
  const source = blocks.map(blockSource).join("\n");
  return runInNewContext(`${source}; ({ ${names.join(", ")} })`, sandbox) as T;
}

type Rules = {
  RULES: Record<
    "nameMax" | "sizesMax" | "sizesFieldMax" | "geoMax" | "frequencyMax" | "htmlMax",
    number
  >;
  SIZE_RE: RegExp;
  GEO_RE: RegExp;
};
const { RULES, SIZE_RE, GEO_RE } = scriptBlock<Rules>(["rules"], ["RULES", "SIZE_RE", "GEO_RE"]);
const { SERVER_FIELDS, FIELD_ORDER } = scriptBlock<{
  SERVER_FIELDS: Array<[RegExp, string]>;
  FIELD_ORDER: string[];
}>(["server-errors"], ["SERVER_FIELDS", "FIELD_ORDER"]);
type Validators = {
  normaliseNumber(raw: string): string;
  normaliseGeo(raw: string): string;
  sizeListOk(raw: string): boolean;
  geoListOk(raw: string): boolean;
  decimalOk(value: string, max: number): boolean;
  wholeOk(value: string, max: number): boolean;
  numberOk(name: string, value: string, maxCpm: number): boolean;
  cpmOrderOk(min: string, max: string): boolean;
};
const V = scriptBlock<Validators>(
  ["rules", "validators"],
  [
    "normaliseNumber",
    "normaliseGeo",
    "sizeListOk",
    "geoListOk",
    "decimalOk",
    "wholeOk",
    "numberOk",
    "cpmOrderOk",
  ],
);

/** The field the form puts a server text under, or null (one message above the button). */
const fieldOf = (text: string) => SERVER_FIELDS.find(([re]) => re.test(text))?.[1] ?? null;

/** The value of `attr` on the element with this id. */
function attrOf(id: string, attr: string): string | undefined {
  const tag = TEMPLATE.match(new RegExp(`<[a-z]+ id="${id}"[^>]*>`))?.[0] ?? "";
  return tag.match(new RegExp(`\\s${attr}="([^"]*)"`))?.[1];
}

// The blocks above run only their own parts; this parses the whole inline script, so a syntax
// error outside them fails here instead of only in the browser
test("the form's whole inline script parses", () => {
  const open = '<script nonce="%%NONCE%%">';
  const start = TEMPLATE.indexOf(open);
  const end = TEMPLATE.indexOf("</script>", start);
  assert.ok(start >= 0 && end > start, "the template has the inline script");
  assert.doesNotThrow(() => new Script(TEMPLATE.slice(start + open.length, end)));
});

describe("the form's limits are the server's", () => {
  const props = lineItemBodySchema(10).properties;

  test("lengths and counts", () => {
    assert.equal(RULES.nameMax, props.name.maxLength);
    assert.equal(RULES.sizesMax, props.sizes.maxItems);
    assert.equal(RULES.sizesFieldMax, MAX_SIZES_FIELD_LENGTH);
    assert.equal(RULES.geoMax, props.geo.maxItems);
    assert.equal(RULES.frequencyMax, props.frequencyPerDay.maximum);
    assert.equal(RULES.htmlMax, props.html.maxLength);
  });

  test("the inputs carry the same limits", () => {
    assert.equal(attrOf("f-name", "maxlength"), String(RULES.nameMax));
    assert.equal(attrOf("f-sizes", "maxlength"), String(RULES.sizesFieldMax));
    assert.equal(attrOf("f-html", "maxlength"), String(RULES.htmlMax));
  });

  test("the number fields are text with a number keyboard (Chrome turned a typed 1,5 into 15)", () => {
    assert.doesNotMatch(TEMPLATE, /type="number"/);
    assert.equal(attrOf("f-minCpm", "inputmode"), "decimal");
    assert.equal(attrOf("f-maxCpm", "inputmode"), "decimal");
    assert.equal(attrOf("f-frequency", "inputmode"), "numeric");
  });

  test("every field the map or the focus order names has a message slot and a text", () => {
    const slots = new Set([...TEMPLATE.matchAll(/data-err="([A-Za-z]+)"/g)].map((m) => m[1]));
    const start = TEMPLATE.indexOf("const FIELD_TEXT = {");
    const textBlock = TEMPLATE.slice(start, TEMPLATE.indexOf("};", start));
    const texts = new Set([...textBlock.matchAll(/^\s+(\w+):/gm)].map((m) => m[1]));
    for (const name of FIELD_ORDER) {
      assert.ok(slots.has(name), `data-err="${name}"`);
      assert.ok(texts.has(name), `FIELD_TEXT.${name}`);
    }
    for (const [, name] of SERVER_FIELDS) assert.ok(FIELD_ORDER.includes(name), name);
  });

  test("the texts name the same limits", () => {
    const side = `${MAX_CREATIVE_SIDE_PX} px`;
    assert.ok(
      TEMPLATE.includes(`GIF or WebP image, each side up to ${side}, or paste HTML.`),
      "the largest side in the file message",
    );
    assert.ok(
      TEMPLATE.includes(`has a picture over ${side} on a side`),
      "the largest side in the HTML message",
    );
    assert.match(TEMPLATE, new RegExp(`id="hint-sizes">[^<]*Up to ${RULES.sizesMax} sizes`));
    // SIZE_PATTERN allows 1 + {0,N} digits on each side (width, height)
    const [width, height, ...rest] = [...SIZE_PATTERN.matchAll(/\{0,(\d+)\}/g)].map((m) =>
      Number(m[1]),
    );
    assert.ok(
      width !== undefined && height !== undefined && rest.length === 0,
      "SIZE_PATTERN no longer has one {0,N} quantifier per side",
    );
    assert.equal(width, height, "the message names one limit for both sides");
    const digits = 1 + width;
    assert.ok(
      TEMPLATE.includes(`each side 1–${"9".repeat(digits)}.`),
      "the largest side in the sizes message",
    );
  });

  test("a size passes in the browser exactly when it passes on the server", () => {
    const server = new RegExp(SIZE_PATTERN);
    const samples = ["300x250", "1x1", "99999x99999", "300X250", "0x0", "300x0", "100000x1"];
    for (const size of [...samples, "01x5", "300 x 250", "x250", "300x", "3e2x250", "-1x5"]) {
      assert.equal(SIZE_RE.test(size), server.test(size), size);
    }
  });

  test("a country code passes in the browser exactly when it passes on the server", () => {
    assert.equal(props.geo.items.pattern, GEO_CODE_PATTERN);
    const server = new RegExp(GEO_CODE_PATTERN);
    for (const code of ["US", "ua", "Pl", "USA", "U", "U1", "11", "", "U S", "ÜA"]) {
      assert.equal(GEO_RE.test(code), server.test(code), code);
    }
  });
});

describe("what the form lets through, the server accepts", () => {
  const MAX_CPM = 10;
  const schema = lineItemBodySchema(MAX_CPM);
  /** The server's verdict on these form fields (the multipart route parses them this way). */
  const serverAccepts = (fields: Record<string, string>) => {
    try {
      return Value.Check(
        schema,
        formToBody({ name: "a", sizes: "1x1", adType: "banner", ...fields }),
      );
    } catch (error) {
      // Only the server's own refusal (a 400) counts; any other error is a broken test
      if ((error as { statusCode?: number }).statusCode === 400) return false;
      throw error;
    }
  };

  test("CPM: a decimal comma is read as a dot; the form refuses anything odd (stricter than the server)", () => {
    const accepted = ["1,5", "1.5", ".5", "1.", "5", "0", "", " 2 ", "10"];
    const refused = ["1,000", "1,555", "abc", "-1", "1e1", "10.01", "0x5"];
    for (const typed of [...accepted, ...refused]) {
      const sent = V.normaliseNumber(typed);
      const ok = V.decimalOk(sent, MAX_CPM);
      assert.equal(ok, accepted.includes(typed), typed);
      if (ok) assert.ok(serverAccepts({ minCpm: sent }), `server refuses "${sent}"`);
    }
  });

  test("frequency cap: whole numbers up to the limit", () => {
    const accepted = ["0", "3", String(RULES.frequencyMax), "", " 7 "];
    const refused = [String(RULES.frequencyMax + 1), "1.5", "1,5", "-1", "abc", "1e2"];
    for (const typed of [...accepted, ...refused]) {
      const sent = V.normaliseNumber(typed);
      const ok = V.wholeOk(sent, RULES.frequencyMax);
      assert.equal(ok, accepted.includes(typed), typed);
      if (ok) assert.ok(serverAccepts({ frequencyPerDay: sent }), `server refuses "${sent}"`);
    }
  });

  test("values over the limits are refused by both", () => {
    for (const typed of ["10.01", "11"]) {
      assert.equal(V.decimalOk(typed, MAX_CPM), false, typed);
      assert.equal(serverAccepts({ minCpm: typed }), false, typed);
    }
    const over = String(RULES.frequencyMax + 1);
    assert.equal(V.wholeOk(over, RULES.frequencyMax), false);
    assert.equal(serverAccepts({ frequencyPerDay: over }), false);
  });

  test("each number field gets its own rule", () => {
    assert.equal(V.numberOk("frequencyPerDay", "1.5", MAX_CPM), false);
    assert.equal(V.numberOk("minCpm", "1.5", MAX_CPM), true);
    assert.equal(V.numberOk("maxCpm", "1.5", MAX_CPM), true);
    assert.equal(V.numberOk("frequencyPerDay", String(MAX_CPM + 1), MAX_CPM), true);
    assert.equal(V.numberOk("maxCpm", String(MAX_CPM + 1), MAX_CPM), false);
  });

  test("Max CPM below Min CPM: the same verdict as the server", () => {
    const pairs: Array<[string, string]> = [
      ["5", "2"],
      ["2", "5"],
      ["2", "2"],
      ["", "2"],
      ["5", ""],
      ["0.5", "0.25"],
    ];
    for (const [min, max] of pairs) {
      let server = true;
      try {
        // The same parsing as the multipart route: formToBody, then the CPM order check
        const body = formToBody({ minCpm: min, maxCpm: max });
        validateCpm(body.minCpm as number | undefined, body.maxCpm as number | undefined);
      } catch {
        server = false;
      }
      assert.equal(V.cpmOrderOk(min, max), server, `${min} / ${max}`);
    }
  });

  test("sizes and countries: the same verdict as the server", () => {
    const sizes = [
      "300x250",
      "300x250, 728X90",
      "300x250,300x250",
      " 300x250 , ",
      Array.from({ length: 10 }, (_, i) => `${i + 1}x1`).join(","),
      Array.from({ length: 11 }, (_, i) => `${i + 1}x1`).join(","),
      "300 x 250",
      "0x0",
      "1x1,".repeat(60),
    ];
    for (const typed of sizes) {
      assert.equal(V.sizeListOk(typed), serverAccepts({ sizes: typed.trim() }), typed);
    }
    const geo = [
      "",
      "us, ua",
      "U",
      "USA",
      "U1",
      "ua",
      "USAAAAAA",
      "ß",
      Array(20).fill("US").join(","),
      Array(21).fill("US").join(","),
    ];
    for (const typed of geo) {
      const sent = V.normaliseGeo(typed);
      assert.equal(V.geoListOk(sent), serverAccepts({ geo: sent }), typed);
    }
    // Upper case for ASCII only: "ß".toUpperCase() is "SS", a valid-looking code
    assert.equal(V.normaliseGeo("ß, ua"), "ß,UA");
  });
});

describe("the form's map of server errors", () => {
  let app: FastifyInstance;
  let cookie: string;
  let seq = 0;
  const maxCpm = () => app.config.MAX_LINE_ITEM_CPM;

  before(async () => {
    app = await createTestApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "form-contract@example.com", password: "password-123" },
    });
    cookie = `token=${res.cookies.find((c) => c.name === "token")?.value ?? ""}`;
  });
  after(() => closeTestApp(app));

  const create = (fields: Record<string, string>, file?: Buffer) => {
    seq += 1;
    const body = multipart(
      { name: `Ad ${seq}`, sizes: "300x250", adType: "banner", ...fields },
      file && { name: "ad.png", type: "image/png", bytes: file },
    );
    return app.inject({
      method: "POST",
      url: "/api/ads/lineitems",
      headers: { ...body.headers, cookie },
      payload: body.payload,
    });
  };

  const OVER_SIDE = pngOfSides(MAX_CREATIVE_SIDE_PX + 1, 1);
  // [case, fields, image?, the field the message goes under]
  const cases: Array<[string, Record<string, string>, Buffer | undefined, string]> = [
    ["blank name", { name: "   " }, PNG_1X1, "name"],
    ["zero size", { sizes: "0x0" }, PNG_1X1, "sizes"],
    [
      "11 sizes",
      { sizes: Array.from({ length: 11 }, (_, i) => `${i + 1}x1`).join(",") },
      PNG_1X1,
      "sizes",
    ],
    ["sizes field too long", { sizes: "1x1,".repeat(60) }, PNG_1X1, "sizes"],
    ["negative Min CPM", { minCpm: "-1" }, PNG_1X1, "minCpm"],
    ["Max CPM over the ceiling", { maxCpm: "OVER" }, PNG_1X1, "maxCpm"],
    ["Max CPM below Min CPM", { minCpm: "5", maxCpm: "2" }, PNG_1X1, "maxCpm"],
    ["a one-letter country", { geo: "U" }, PNG_1X1, "geo"],
    ["a three-letter country", { geo: "USA" }, PNG_1X1, "geo"],
    ["a country with a digit", { geo: "U1" }, PNG_1X1, "geo"],
    ["a letter that upper-cases to two", { geo: "ß" }, PNG_1X1, "geo"],
    ["21 countries", { geo: Array(21).fill("US").join(",") }, PNG_1X1, "geo"],
    ["fractional frequency cap", { frequencyPerDay: "1.5" }, PNG_1X1, "frequencyPerDay"],
    ["unknown ad type", { adType: "popup" }, PNG_1X1, "adType"],
    ["no creative", {}, undefined, "creative"],
    ["a file that is not an image", {}, Buffer.from("%PDF-1.4 not an image"), "creative"],
    ["a file over the side limit", {}, OVER_SIDE, "creative"],
    [
      "HTML with a picture over the side limit",
      { html: `<img src="data:image/png;base64,${OVER_SIDE.toString("base64")}">` },
      undefined,
      "html",
    ],
    ["HTML with nothing allowed", { html: "<script>alert(1)</script>" }, undefined, "html"],
    ["HTML over the length", { html: `<b>${"x".repeat(20_001)}</b>` }, undefined, "html"],
    [
      "HTML over the element cap",
      // Distinct ids: the parser re-creates at most 3 identical formatting elements
      {
        html: `<p>${Array.from({ length: 120 }, (_, i) => `<b id=${i}>`).join("")}${"<p>x</p>".repeat(1_300)}`,
      },
      undefined,
      "html",
    ],
    ["HTML nested too deeply", { html: `${"<b>".repeat(70)}x` }, undefined, "html"],
  ];

  for (const [name, fields, file, expected] of cases) {
    test(`${name} → under ${expected}`, async () => {
      const resolved = { ...fields };
      if (resolved.maxCpm === "OVER") resolved.maxCpm = String(maxCpm() + 1);
      const res = await create(resolved, file);
      assert.equal(res.statusCode, 400, res.body);
      const body = res.json<{ error?: string; message?: string }>();
      const text = body.error ?? body.message ?? "";
      assert.equal(fieldOf(text), expected, `server text: ${text}`);
    });
  }

  test("HTML that fits the counter is not refused for its line breaks (sent as CRLF)", async () => {
    // 100 lines of 199 characters: 19,999 as typed, 20,098 with CRLF line breaks
    const html = Array(100)
      .fill(`<b>${"a".repeat(192)}</b>`)
      .join("\r\n");
    const res = await create({ html });
    assert.equal(res.statusCode, 201, res.body);
  });

  test("countries typed in lower case with spaces are stored as upper-case codes", async () => {
    const res = await create({ geo: " ua, pl " }, PNG_1X1);
    assert.equal(res.statusCode, 201, res.body);
    const item = await app.prisma.lineItem.findUnique({
      where: { id: res.json<{ id: string }>().id },
    });
    assert.deepEqual(item?.geo, ["UA", "PL"]);
  });

  test("a 400 that is not about a field goes above the button", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/ads/lineitems",
      headers: { cookie, "content-type": "application/json" },
      payload: "{}",
    });
    assert.equal(res.statusCode, 400);
    assert.equal(fieldOf(res.json<{ error: string }>().error), null);
  });
});

describe("the server answers the form's session renewal relies on", () => {
  let app: FastifyInstance;
  before(async () => {
    app = await createTestApp();
  });
  after(() => closeTestApp(app));

  const body = () =>
    multipart(
      { name: "Renewed", sizes: "300x250", adType: "banner" },
      {
        name: "ad.png",
        type: "image/png",
        bytes: PNG_1X1,
      },
    );
  const create = (cookie: string) => {
    const b = body();
    return app.inject({
      method: "POST",
      url: "/api/ads/lineitems",
      headers: { ...b.headers, cookie },
      payload: b.payload,
    });
  };

  test("an expired access token: 401, one refresh, then the same request succeeds", async () => {
    const reg = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "form-renew@example.com", password: "password-123" },
    });
    const refresh = reg.cookies.find((c) => c.name === "refresh")?.value ?? "";
    assert.ok(refresh, "registration sets the refresh cookie");

    // The browser drops the access cookie when it expires; the refresh cookie stays
    assert.equal((await create("")).statusCode, 401);
    const renewed = await app.inject({
      method: "POST",
      url: "/api/auth/refresh",
      headers: { cookie: `refresh=${refresh}` },
    });
    assert.equal(renewed.statusCode, 200);
    const token = renewed.cookies.find((c) => c.name === "token")?.value ?? "";
    assert.equal((await create(`token=${token}`)).statusCode, 201);
  });

  test("no refresh cookie: the refresh answers 401 (the form then says the session expired)", async () => {
    const res = await app.inject({ method: "POST", url: "/api/auth/refresh" });
    assert.equal(res.statusCode, 401);
  });
});

describe("the form follows the parent's colour scheme", () => {
  // A frame whose scheme differs from its parent's gets an opaque canvas from the browser
  test("the first paint takes the scheme from the theme the server put on the root", () => {
    const headStyle = (/<head>[\s\S]*?<style>([\s\S]*?)<\/style>/.exec(TEMPLATE)?.[1] ?? "")
      // A rule left inside a comment does not apply
      .replace(/\/\*[\s\S]*?\*\//g, "");
    assert.match(headStyle, /:root\s*\{[^}]*\bcolor-scheme:\s*light dark\s*(?:;[^}]*)?\}/);
    assert.match(
      headStyle,
      /:root\[data-initial-theme="dark"\]\s*\{[^}]*\bcolor-scheme:\s*dark\s*(?:;[^}]*)?\}/,
    );
    assert.match(
      headStyle,
      /:root\[data-initial-theme="light"\]\s*\{[^}]*\bcolor-scheme:\s*light\s*(?:;[^}]*)?\}/,
    );
  });

  test("only the embedding window's theme messages reach applyTheme", () => {
    const origin = "https://site.test";
    const parent = {};
    const listeners: Array<(ev: unknown) => void> = [];
    const themes: boolean[] = [];
    scriptBlock<object>(["message"], [], {
      ORIGIN: origin,
      window: {
        parent,
        addEventListener: (_type: string, listener: (ev: unknown) => void) =>
          listeners.push(listener),
      },
      applyTheme: (isDark: boolean) => themes.push(isDark),
    });
    assert.equal(listeners.length, 1);
    const send = (ev: object) => listeners[0]?.(ev);

    send({ origin, source: parent, data: { type: "theme", dark: true } });
    send({ origin, source: parent, data: { type: "theme", dark: false } });
    send({ origin: "https://evil.test", source: parent, data: { type: "theme", dark: true } });
    send({ origin, source: {}, data: { type: "theme", dark: true } });
    send({ origin, source: parent, data: null });
    send({ origin, source: parent, data: { type: "resize", dark: true } });

    assert.deepEqual(themes, [true, false]);
  });

  test("a theme message sets the scheme, the dark class and data-theme", () => {
    const classes = new Set<string>();
    const attributes = new Map<string, string>();
    const style = { colorScheme: "" };
    // JSON: objects made in the vm context have another realm's prototype
    const sent: string[] = [];
    let resizes = 0;
    const sandbox = {
      document: { documentElement: { style } },
      themeRoot: {
        classList: {
          toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)),
        },
        setAttribute: (name: string, value: string) => attributes.set(name, value),
        removeAttribute: (name: string) => attributes.delete(name),
      },
      resize: () => {
        resizes += 1;
      },
      toParent: (data: unknown) => sent.push(JSON.stringify(data)),
    };
    const { applyTheme } = scriptBlock<{ applyTheme(isDark: boolean): void }>(
      ["theme"],
      ["applyTheme"],
      sandbox,
    );

    applyTheme(true);
    assert.equal(style.colorScheme, "dark");
    assert.ok(classes.has("dark"));
    assert.equal(attributes.get("data-theme"), "dark");

    applyTheme(false);
    assert.equal(style.colorScheme, "light");
    assert.ok(!classes.has("dark"));
    assert.ok(!attributes.has("data-theme"));

    // The FE waits for the ack, and the new height follows the theme's layout
    assert.deepEqual(sent, ['{"type":"ack"}', '{"type":"ack"}']);
    assert.equal(resizes, 2);
  });
});

describe("the form's messages for failed answers", () => {
  // The <a> showMessage builds (the fake document's createElement gives it the tag)
  type Anchor = {
    tag: string;
    className: string;
    href: string;
    target: string;
    textContent: string;
  };
  type Shown = {
    alert: string;
    text: string;
    link?: Omit<Anchor, "textContent"> & { text: string };
  };
  const AD_LIMIT = "7";
  const IMAGE_KB = 500;

  /** The form's real showMessage and showServerError over a fake page; records what they show. */
  function form() {
    // Each message the alert shows, with the link showMessage appended to it
    let shown: Shown[] = [];
    let fieldErrors: string[] = [];
    // The alert's colour: showMessage clears it, then adds the one for its kind
    let alert = "";
    const sandbox = {
      msg: {
        classList: {
          add: (name: string) => {
            alert = name;
          },
          remove: () => {
            alert = "";
          },
        },
      },
      iconAlert: {},
      document: {
        getElementById: () => ({}),
        createElement: (tag: string) => ({ tag }),
      },
      fill: (_node: unknown, text: string) => {
        if (!text) return null;
        const entry: Shown = { alert: "", text };
        shown.push(entry);
        return {
          append: (_space: string, a: Anchor) => {
            entry.link = {
              tag: a.tag,
              className: a.className,
              href: a.href,
              target: a.target,
              text: a.textContent,
            };
          },
        };
      },
      // JSON: objects made in the vm context have another realm's prototype
      showFieldErrors: (errors: object) => fieldErrors.push(JSON.stringify(errors)),
      FIELD_TEXT: { name: "Enter a name." },
      form: { dataset: { adLimit: AD_LIMIT } },
      maxImageKb: IMAGE_KB,
    };
    const api = scriptBlock<{
      LOGIN_URL: string;
      MY_ADS_URL: string;
      showServerError(res: { status: number; json(): Promise<unknown> }): Promise<void>;
    }>(
      ["server-errors", "show-message", "server-answer"],
      ["LOGIN_URL", "MY_ADS_URL", "showServerError"],
      sandbox,
    );
    const answer = async (status: number, body: unknown = {}) => {
      shown = [];
      fieldErrors = [];
      // A body that is an Error: the answer is not JSON
      const json = async () => {
        if (body instanceof Error) throw body;
        return body;
      };
      await api.showServerError({ status, json });
      // The class is added after fill, so it is read once the answer is shown
      for (const entry of shown) entry.alert = alert;
      return { shown: shown.map((entry) => JSON.stringify(entry)), fieldErrors };
    };
    return { api, answer };
  }

  test("the links go to the site's pages", () => {
    const { api } = form();
    // = the FE's PATHS.myAds and its sign-in route
    assert.equal(api.MY_ADS_URL, "/ads/mine");
    assert.equal(api.LOGIN_URL, "/login?next=%2Fads%2Fcreate");
  });

  test("409: the limit message links to «My ads» in the top window", async () => {
    const { answer } = form();
    const { shown, fieldErrors } = await answer(409);
    assert.deepEqual(shown, [
      JSON.stringify({
        alert: "alert-danger",
        text: `You’ve reached the limit of ${AD_LIMIT} ads. Delete an ad to add another.`,
        link: { tag: "a", className: "link", href: "/ads/mine", target: "_top", text: "My ads" },
      }),
    ]);
    assert.deepEqual(fieldErrors, []);
  });

  test("other answers keep their messages", async () => {
    const { answer } = form();
    const message = (text: string) => [JSON.stringify({ alert: "alert-danger", text })];
    assert.deepEqual((await answer(401)).shown, [
      JSON.stringify({
        alert: "alert-danger",
        text: "Your session has expired.",
        link: {
          tag: "a",
          className: "link",
          href: "/login?next=%2Fads%2Fcreate",
          target: "_top",
          text: "Sign in again",
        },
      }),
    ]);
    assert.deepEqual(
      (await answer(404)).shown,
      message("Something went wrong. Reload the page and try again."),
    );
    assert.deepEqual(
      (await answer(429)).shown,
      message("Too many ads in a short time. Try again in a minute."),
    );
    for (const status of [500, 502, 503]) {
      assert.deepEqual((await answer(status)).shown, message("Couldn’t create the ad. Try again."));
    }
    assert.deepEqual(
      (await answer(400, { error: "something else" })).shown,
      message("Check the form and try again."),
    );

    // The server's text is only used to pick a field: any other 400 gets the general message
    for (const body of [
      { message: "something else" },
      { error: 42 },
      null,
      new Error("not JSON"),
    ]) {
      assert.deepEqual((await answer(400, body)).shown, message("Check the form and try again."));
    }
    // The older `message` key picks a field as well
    assert.deepEqual((await answer(400, { message: "name must be shorter" })).fieldErrors, [
      JSON.stringify({ name: "Enter a name." }),
    ]);

    const tooBig = await answer(413);
    assert.deepEqual(tooBig.shown, []);
    assert.deepEqual(tooBig.fieldErrors, [
      JSON.stringify({ creative: `The image is larger than ${IMAGE_KB} KB.` }),
    ]);

    const named = await answer(400, { error: "name must be shorter" });
    assert.deepEqual(named.shown, []);
    assert.deepEqual(named.fieldErrors, [JSON.stringify({ name: "Enter a name." })]);
  });
});
