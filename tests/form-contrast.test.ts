import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

// The built file, the one browsers get (CI checks that it matches src/ssr/embed.css)
const CSS = readFileSync(new URL("../public/assets/tw-embed.css", import.meta.url), "utf8");

const FORM = readFileSync(
  new URL("../src/modules/adserver/ssr/templates/create-lineitem.html", import.meta.url),
  "utf8",
);

/** WCAG 1.4.11: the border of a form control against what is next to it. */
const MIN_BORDER_CONTRAST = 3;

/** The value `property` gets from the rules with exactly this selector (the last one wins). */
function declared(selector: string, property: string): string {
  const values = [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selectors]) => selectors?.split(",").includes(selector))
    .flatMap(([, , body]) => body?.split(";") ?? [])
    .filter((line) => line.startsWith(`${property}:`))
    .map((line) => line.slice(property.length + 1));
  const value = values.at(-1);
  assert.ok(value, `${selector} sets ${property}`);
  return value;
}

/** The name of the token in `var(--token)`. */
function tokenOf(value: string): string {
  const name = /^var\((--app-[\w-]+)\)$/.exec(value)?.[1];
  assert.ok(name, `"${value}" is a colour token`);
  return name;
}

/** The three channels of `#rgb` or `#rrggbb`, 0 to 1. */
function channels(hex: string): number[] {
  assert.match(hex, /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i, `"${hex}" is a hex colour`);
  const digits = hex.slice(1);
  const pairs = digits.length === 3 ? [...digits].map((d) => d + d) : digits.match(/../g);
  return (pairs ?? []).map((pair) => Number.parseInt(pair, 16) / 255);
}

/** WCAG relative luminance. */
function luminance(hex: string): number {
  const [r = 0, g = 0, b = 0] = channels(hex).map((c) =>
    c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [dark = 0, light = 0] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (light + 0.05) / (dark + 0.05);
}

describe("Create ad form: field borders", () => {
  test("the contrast formula gives the known values", () => {
    assert.equal(contrast("#000", "#ffffff"), 21);
    assert.equal(contrast("#777777", "#fff").toFixed(2), "4.48");
  });

  for (const [theme, selector] of [
    ["light", ".theme-root"],
    ["dark", ".theme-root.dark"],
  ] as const) {
    test(`a field border is at least 3:1 in the ${theme} theme`, () => {
      const border = declared(selector, tokenOf(declared(".field", "border-color")));
      // Inside the field, on the card (a direct visit) and on the page (in the site's frame the
      // form has no card and is transparent)
      const inside = tokenOf(declared(".field", "background-color"));
      const card = tokenOf(declared(".card", "background-color"));
      for (const token of [inside, card, "--app-page"]) {
        const background = declared(selector, token);
        const ratio = contrast(border, background);
        assert.ok(
          ratio >= MIN_BORDER_CONTRAST,
          `${border} on ${token} ${background} is ${ratio.toFixed(2)}:1`,
        );
      }
    });
  }

  test("every visible control is a .field with no border class of its own", () => {
    const controls = [...FORM.matchAll(/<(?:input|select|textarea)\b[^>]*>/g)]
      .map(([tag]) => tag)
      // The radios and the file input are visually hidden: their labels are what one sees
      .filter((tag) => !/type="(?:radio|file)"/.test(tag));
    assert.equal(controls.length, 8);
    for (const tag of controls) {
      const classes = /\bclass="([^"]*)"/.exec(tag)?.[1]?.split(/\s+/) ?? [];
      assert.ok(classes.includes("field"), `a .field: ${tag}`);
      assert.ok(!classes.some((name) => /(?:^|:)border/.test(name)), `no border class: ${tag}`);
    }
  });

  test("an invalid field has the red border, focused or not", () => {
    for (const selector of [".field[aria-invalid=true]", ".field[aria-invalid=true]:focus"]) {
      assert.equal(declared(selector, "border-color"), "var(--app-danger)");
    }
  });

  test("cards and buttons keep the quiet border", () => {
    for (const selector of [".card", ".btn-ghost", ".dropzone"]) {
      assert.equal(declared(selector, "border-color"), "var(--app-border)");
    }
  });
});
