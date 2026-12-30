import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { sanitizeCreativeHtml } from "../src/modules/adserver/creative.js";
import {
  HOUSE_AD_SIZES,
  type HouseAdSize,
  houseAdHtml,
} from "../src/modules/adserver/house-ads.js";
import { type SlotCreativeSpec, slotCreativeHtml } from "../src/modules/adserver/slot-creative.js";

/** The operator's house ads (DES14-8): one quiet palette, no sign-in text, no link. */
const PALETTE = ["#1c1a2e", "#3a3566", "#ffffff", "#c9cbd6", "#b4a5ff"];
/** The loud per-size colours of the old seed creatives. */
const OLD_COLORS = ["#1f6f50", "#24507a", "#5b3f8c", "#8a4b16", "#7a2440"];
const SIGN_IN_TEXT = /sign[\s-]?(in|up)|signing in|signed in|log[\s-]?in|create your own/i;

const SIDEBAR = "This is our own ad.<br>AdTell is a demo of online ads";
const WIDE = "This is our own ad, nobody paid for it";
const PHONE = "This is our own ad,<br>nobody paid for it";

const ONE_LINE = "flex-direction:row;justify-content:space-between;gap:12px;padding:0 16px";
const STACKED = "flex-direction:column;justify-content:center;gap:10px;padding:16px";
const box = (w: number, h: number, flex: string) =>
  `width:${w}px;height:${h}px;box-sizing:border-box;overflow:hidden;background:#1c1a2e;` +
  `border:1px solid #3a3566;color:#c9cbd6;font-family:Arial,sans-serif;display:flex;` +
  `align-items:center;text-align:center;${flex}`;
const headline = (px: number) => `<strong style="color:#ffffff;font-size:${px}px">AdTell</strong>`;
const tagline = (text: string) => `<span style="font-size:13px">${text}</span>`;
/** Plain text, no frame: a label, not something to press. */
const LABEL = '<span style="color:#b4a5ff;white-space:nowrap;font-size:12px">House ad</span>';
const BUTTON_LOOK = /border|padding|background/;

/** Exact output per size: layout, headline size and which tagline. */
const EXPECTED: Record<HouseAdSize, string> = {
  "300x250": `<div style="${box(300, 250, STACKED)}">${headline(20)}${tagline(SIDEBAR)}${LABEL}</div>`,
  "300x600": `<div style="${box(300, 600, STACKED)}">${headline(20)}${tagline(SIDEBAR)}${LABEL}</div>`,
  "728x90": `<div style="${box(728, 90, ONE_LINE)}">${headline(16)}${tagline(WIDE)}${LABEL}</div>`,
  "970x90": `<div style="${box(970, 90, ONE_LINE)}">${headline(16)}${tagline(WIDE)}${LABEL}</div>`,
  "320x50": `<div style="${box(320, 50, ONE_LINE)}">${headline(16)}${tagline(PHONE)}${LABEL}</div>`,
};

/** The text a visitor reads: the markup with its tags removed. */
const visibleText = (html: string) => html.replace(/<[^>]*>/g, " ");

describe("house ads (DES14-8)", () => {
  test("one house ad per site slot size, the five the seed publishes", () => {
    assert.deepEqual([...HOUSE_AD_SIZES].sort(), Object.keys(EXPECTED).sort());
  });

  for (const size of HOUSE_AD_SIZES) {
    describe(size, () => {
      const html = houseAdHtml(size);

      test("says nothing about signing in and links nowhere", () => {
        assert.doesNotMatch(visibleText(html), SIGN_IN_TEXT);
        assert.ok(!html.includes("<a"), `a link in the ${size} house ad: ${html}`);
      });

      test("says in plain words whose ad it is", () => {
        assert.match(visibleText(html), /This is our own ad/);
        assert.doesNotMatch(visibleText(html), /bidding|prebid|cpm|server|slot/i);
      });

      test("the outer box is the slot size, border included", () => {
        const [w, h] = size.split("x");
        const outer = /^<div style="([^"]*)">/.exec(html)?.[1] ?? "";
        assert.ok(
          outer.startsWith(`width:${w}px;height:${h}px;box-sizing:border-box;overflow:hidden;`),
          `outer box of ${size}: ${outer}`,
        );
      });

      test("the sanitiser keeps every byte, so this is what the database stores", () => {
        assert.equal(sanitizeCreativeHtml(html), html);
      });

      test("every colour is from the palette", () => {
        const colors = html.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
        assert.ok(colors.length > 0, `no colour in the ${size} house ad`);
        for (const color of colors) {
          assert.ok(PALETTE.includes(color.toLowerCase()), `${color} is not in the palette`);
        }
      });

      test("none of the old loud colours is left", () => {
        // On its own, not after the palette check: it still fails if the palette takes an old colour
        const lower = html.toLowerCase();
        for (const color of OLD_COLORS) {
          assert.ok(!lower.includes(color), `${color} is an old colour, in the ${size} house ad`);
        }
      });

      test("the label has no frame, padding or fill, so it does not look like a button", () => {
        const label = /<span style="([^"]*)">House ad<\/span>/.exec(html)?.[1];
        assert.ok(label !== undefined, `no House ad label in ${size}: ${html}`);
        assert.doesNotMatch(label, BUTTON_LOOK);
      });

      test("exact markup: headline, tagline for the size, label", () => {
        assert.equal(html, EXPECTED[size]);
      });
    });
  }

  test("the sidebar rectangle and the wide banners next to it say different things", () => {
    const text = (size: (typeof HOUSE_AD_SIZES)[number]) => visibleText(houseAdHtml(size));
    for (const wide of ["728x90", "970x90"] as const) {
      assert.notEqual(text(wide), text("300x250"), `${wide} repeats the 300x250 text`);
    }
  });
});

describe("slotCreativeHtml tagline lines", () => {
  const spec = (size: string, tagline: SlotCreativeSpec["tagline"]): SlotCreativeSpec => ({
    size,
    background: "#000000",
    text: "#ffffff",
    headline: "H",
    headlineColor: "#ffffff",
    tagline,
    label: "L",
    labelStyle: "color:#ffffff",
  });
  const taglineOf = (html: string) => /<span style="font-size:13px">(.*?)<\/span>/.exec(html)?.[1];

  test("each line is escaped on its own and the lines are joined by one real <br>", () => {
    const html = slotCreativeHtml(spec("300x250", ["<i>a</i>", "b & c"]));
    assert.equal(taglineOf(html), "&lt;i&gt;a&lt;/i&gt;<br>b &amp; c");
  });

  test("one string is still one escaped line", () => {
    const html = slotCreativeHtml(spec("300x250", "x <br> y"));
    assert.equal(taglineOf(html), "x &lt;br&gt; y");
  });

  test("the tagline shows from 1px above the threshold", () => {
    const html = slotCreativeHtml(spec("320x46", ["a", "b"]));
    assert.equal(taglineOf(html), "a<br>b");
  });

  test("no tagline of any kind in a slot too short for it", () => {
    const html = slotCreativeHtml(spec("320x45", ["a", "b"]));
    assert.equal(taglineOf(html), undefined, html);
  });
});
