import { strict as assert } from "node:assert";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { renderCreateLineItem } from "../src/modules/adserver/ssr/pages/create-lineitem.js";
import { closeTestApp, createTestApp, createTestAppWithEnv } from "./setup.js";

const TAILWIND_CSS = "/public/assets/tw-embed.css";

let app: FastifyInstance;

describe("server-rendered line-item form", () => {
  before(async () => {
    app = await createTestApp();
    await app.prisma.refreshToken.deleteMany();
    await app.prisma.user.deleteMany();
  });
  after(async () => {
    await closeTestApp(app);
  });

  test("a guest is sent to the site's login page, back here after", async () => {
    const res = await app.inject({ method: "GET", url: "/create-lineitem?theme=dark" });
    assert.equal(res.statusCode, 302);
    assert.equal(
      res.headers.location,
      `${app.config.APP_ORIGIN || "http://localhost:5173"}/login?next=%2Fcreate-lineitem`,
    );
  });

  test("loads Tailwind in the document head, not only inside the shadow root", async () => {
    const register = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "form@example.com", password: "password-123" },
    });
    assert.equal(register.statusCode, 201);
    const token = register.cookies.find((c) => c.name === "token")?.value ?? "";

    const res = await app.inject({
      method: "GET",
      url: "/create-lineitem",
      headers: { cookie: `token=${token}` },
    });
    assert.equal(res.statusCode, 200);
    // Documented as text/html: the response schema must not turn the page into JSON
    assert.match(String(res.headers["content-type"]), /^text\/html/);
    // Browsers ignore @property and @font-face inside a shadow root: without the document-level
    // copy the focus rings have no value and the form falls back to the system font
    const headEnd = res.body.indexOf("</head>");
    assert.ok(headEnd > 0, "the page has a head");
    const head = res.body.slice(0, headEnd);
    assert.match(head, new RegExp(`<link rel="stylesheet" href="${TAILWIND_CSS}`));
  });

  test("shows the server's image size limit and checks it before sending", async () => {
    const register = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "limit@example.com", password: "password-123" },
    });
    const token = register.cookies.find((c) => c.name === "token")?.value ?? "";
    const res = await app.inject({
      method: "GET",
      url: "/create-lineitem",
      headers: { cookie: `token=${token}` },
    });
    assert.equal(res.statusCode, 200);
    const limit = app.config.MAX_CREATIVE_IMAGE_BYTES;
    assert.match(res.body, new RegExp(`up to ${Math.floor(limit / 1024)} KB`));
    assert.match(res.body, new RegExp(`data-max-bytes="${limit}"`));
    assert.doesNotMatch(res.body, /%%MAX_IMAGE/);
  });

  test("starts in the theme the site passes; anything else follows the system", async () => {
    const register = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "theme@example.com", password: "password-123" },
    });
    const token = register.cookies.find((c) => c.name === "token")?.value ?? "";
    const themeOf = async (query: string): Promise<string | undefined> => {
      const res = await app.inject({
        method: "GET",
        url: `/create-lineitem${query}`,
        headers: { cookie: `token=${token}` },
      });
      assert.equal(res.statusCode, 200);
      return /data-initial-theme="([^"]*)"/.exec(res.body)?.[1];
    };
    assert.equal(await themeOf("?theme=dark"), "dark");
    assert.equal(await themeOf("?theme=light"), "light");
    assert.equal(await themeOf(""), "auto");
    assert.equal(await themeOf("?theme="), "auto");
    assert.equal(await themeOf("?theme=DARK"), "auto");
    assert.equal(await themeOf("?theme=dark&theme=light"), "auto");
    assert.equal(await themeOf(`?theme=${encodeURIComponent('"><script>x</script>')}`), "auto");
  });

  test("fills every placeholder and drops the fields the server never reads", async () => {
    const register = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "fields@example.com", password: "password-123" },
    });
    const token = register.cookies.find((c) => c.name === "token")?.value ?? "";
    const res = await app.inject({
      method: "GET",
      url: "/create-lineitem",
      headers: { cookie: `token=${token}` },
    });
    assert.equal(res.statusCode, 200);
    assert.doesNotMatch(res.body, /%%[A-Z_]+%%/);
    // The page carries the account e-mail: never kept by a shared or browser cache
    assert.match(String(res.headers["cache-control"]), /no-store/);
    assert.match(
      res.body,
      new RegExp(`id="f-maxCpm"[^>]*data-max="${app.config.MAX_LINE_ITEM_CPM}"`),
    );
    // The names formToBody reads (routes.ts), plus the file part
    for (const field of [
      "name",
      "sizes",
      "adType",
      "minCpm",
      "maxCpm",
      "geo",
      "frequencyPerDay",
      "html",
      "creative",
    ]) {
      assert.match(res.body, new RegExp(`name="${field}"`), `the form sends ${field}`);
    }
    assert.match(res.body, new RegExp(`in each ${app.config.FREQUENCY_WINDOW_HOURS} h window`));
    assert.match(res.body, /<html lang="en"/);
    for (const dead of ["csrfToken", "startDate", "endDate", 'name="active"']) {
      assert.ok(!res.body.includes(dead), `${dead} is not in the form`);
    }
    assert.doesNotMatch(res.body, /\p{Extended_Pictographic}/u, "no emoji");
    assert.doesNotMatch(res.body, /gradient/, "no gradient");
    // The creative preview runs no scripts (the server strips them anyway)
    assert.match(res.body, /<iframe[^>]*sandbox=""/);
    assert.doesNotMatch(res.body, /allow-scripts/);
  });

  test("an e-mail with script characters stays text, outside the script", async () => {
    // Valid for the register schema (ajv "email" allows ` $ { } & in the local part)
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal "${x}" is the attack being tested
    const email = "a${x}`b$&@x.com";
    const register = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email, password: "password-123" },
    });
    assert.equal(register.statusCode, 201);
    const token = register.cookies.find((c) => c.name === "token")?.value ?? "";
    const res = await app.inject({
      method: "GET",
      url: "/create-lineitem",
      headers: { cookie: `token=${token}` },
    });
    assert.equal(res.statusCode, 200);
    // Escaped in the attribute, and "$&" not expanded by the replacement
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the same literal, escaped
    assert.ok(res.body.includes('data-user-email="a${x}`b$&amp;@x.com"'), "escaped attribute");
    const script = res.body.slice(res.body.indexOf("<script"), res.body.lastIndexOf("</script>"));
    assert.ok(!script.includes("b$&"), "the address is not inside the script");

    // Filled last: a token inside the address is not expanded by a later replacement (sign-up
    // lowercases e-mails, so this calls the renderer directly)
    const tokenEmail = "%%THEME%%@x.com";
    const page = renderCreateLineItem({
      user: { email: tokenEmail },
      maxImageBytes: 1024,
      maxCpm: 1,
      frequencyWindowHours: 1,
      adLimit: 1,
      theme: "dark",
      nonce: "bm9uY2U=",
    });
    assert.ok(page.includes(`data-user-email="${tokenEmail}"`), "token kept as text");
  });

  test("the stylesheet it links is served", async () => {
    const res = await app.inject({ method: "GET", url: TAILWIND_CSS });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers["content-type"]), /text\/css/);
    // The focus rings need it; browsers honour @property only from the document-level copy
    assert.match(res.body, /@property --tw-ring-color\{/);
    // Inter loads only from the document-level copy too (fonts in a shadow root are ignored)
    assert.match(res.body, /@font-face\{font-family:Inter/);
    // Classes only the script switches on: a stale or mis-scanned build would miss them
    for (const cls of [
      "is-dragover",
      "peer-checked\\\\:bg-accent-solid",
      "alert-success",
      "alert-danger",
    ]) {
      assert.match(res.body, new RegExp(`\\.${cls}`), `${cls} is in the CSS`);
    }
  });

  test("every font the stylesheet asks for is served", async () => {
    const css = await app.inject({ method: "GET", url: TAILWIND_CSS });
    const fonts = [...css.body.matchAll(/url\("?(\/public\/fonts\/[^")]+)"?\)/g)].map((m) => m[1]);
    assert.equal(fonts.length, 3, "Inter 400, 500 and 600");
    for (const url of fonts) {
      const res = await app.inject({ method: "GET", url: url ?? "" });
      assert.equal(res.statusCode, 200, `${url} is served`);
      assert.match(String(res.headers["content-type"]), /font\/woff2/);
    }
  });
});

describe("the limit named by the form and by the list of own ads", () => {
  // Every form submit makes an ad and a creative, so whichever cap is lower stops it first
  for (const [ads, creatives, lower] of [
    ["7", "3", "3"],
    ["4", "9", "4"],
  ] as const) {
    test(`ads cap ${ads}, creatives cap ${creatives} → both name ${lower}`, async () => {
      // createTestApp starts from an empty database
      const capped = await createTestAppWithEnv({
        MAX_LINE_ITEMS_PER_USER: ads,
        MAX_CREATIVES_PER_USER: creatives,
      });
      try {
        const register = await capped.inject({
          method: "POST",
          url: "/api/auth/register",
          payload: { email: `cap-${ads}-${creatives}@example.com`, password: "password-123" },
        });
        const token = register.cookies.find((c) => c.name === "token")?.value ?? "";
        const res = await capped.inject({
          method: "GET",
          url: "/create-lineitem",
          headers: { cookie: `token=${token}` },
        });
        assert.equal(res.statusCode, 200);
        assert.ok(res.body.includes(`data-ad-limit="${lower}"`), `the form names ${lower}`);

        const list = await capped.inject({
          method: "GET",
          url: "/api/adserver/line-items",
          headers: { cookie: `token=${token}` },
        });
        assert.equal(list.statusCode, 200);
        assert.deepEqual(list.json(), { items: [], limit: Number(lower) });
      } finally {
        await closeTestApp(capped);
      }
    });
  }
});
