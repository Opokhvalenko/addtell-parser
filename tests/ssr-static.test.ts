import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";

/** A file of the backend, wherever the test runner was started. */
const backendFile = (relative: string) => new URL(`../${relative}`, import.meta.url);

const EMBED_CSS = backendFile("src/ssr/embed.css");
const TEMPLATE = backendFile("src/modules/adserver/ssr/templates/create-lineitem.html");

// A hex colour in a value position (not an id like `#add` or `#add-btn`), a colour function,
// or a pixel size
const LITERALS: ReadonlyArray<readonly [string, RegExp]> = [
  ["hex colour", /(?<=[:\s,("'])#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})(?![-\w])/gi],
  ["colour function", /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color(?:-mix)?)\(/gi],
  ["px size", /\b\d+(?:\.\d+)?px\b/gi],
];

/** Blanks every match of `re` but keeps its line breaks, so failures name the real lines. */
const blank = (text: string, re: RegExp) => text.replace(re, (part) => part.replace(/[^\n]/g, ""));

/** The lines of `text` that contain a literal, as "line (kind): text" (1-based). */
function literalLines(text: string): string[] {
  return text.split("\n").flatMap((line, i) =>
    LITERALS.filter(([, re]) => {
      re.lastIndex = 0;
      return re.test(line);
    }).map(([kind]) => `${i + 1} (${kind}): ${line.trim()}`),
  );
}

describe("SSR form styles use tokens only", () => {
  test("the literal check catches colours and px, not element ids", () => {
    assert.equal(literalLines("color: #fff;\nborder: 1px;\nbg: oklch(0.5 0 0);").length, 3);
    assert.deepEqual(literalLines("#add { }\nquerySelector('#add-btn')\n#fade_x"), []);
  });

  test("embed.css has no literal colours or px outside the token block", () => {
    const raw = readFileSync(EMBED_CSS, "utf8");
    // Values live only here (palette B, both themes)
    const tokenBlock = /\/\* tokens:start \*\/[\s\S]*?\/\* tokens:end \*\//;
    assert.match(raw, tokenBlock, "the token block markers are in place");
    const css = blank(blank(raw, tokenBlock), /@font-face\s*\{[^}]*\}/g);
    assert.deepEqual(literalLines(css), []);
  });

  test("the form template has no literal colours or px", () => {
    assert.deepEqual(literalLines(readFileSync(TEMPLATE, "utf8")), []);
  });
});

describe("Docker image", () => {
  test("copies every folder under public/ that is not built inside the image", () => {
    const dockerfile = readFileSync(backendFile("Dockerfile"), "utf8");
    const builtInImage = new Set(["assets"]);
    const folders = readdirSync(backendFile("public"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !builtInImage.has(entry.name))
      .map((entry) => entry.name);
    assert.ok(folders.includes("fonts"), "the self-hosted fonts are in public/");
    for (const folder of folders) {
      assert.match(
        dockerfile,
        new RegExp(`^COPY public/${folder} \\./public/${folder}\\s*$`, "m"),
        `the image serves public/${folder} (or remove a stale local public/${folder})`,
      );
    }
  });

  test("leaves public/ owned by root: nothing writes to it at run time", () => {
    // One instruction per line: a `\` continuation joins the next line
    const instructions = readFileSync(backendFile("Dockerfile"), "utf8").replace(
      /\\[ \t]*\r?\n/g,
      " ",
    );
    assert.doesNotMatch(
      instructions,
      /^(?:ADD|COPY|RUN)\b(?=[^\n]*\bch(?:own|mod)\b)[^\n]*(?:\s|\/)public(?:\/|\s|$)/m,
    );
  });
});
