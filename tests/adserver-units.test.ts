import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { Type } from "@sinclair/typebox";
import { DEMO_ADS, type DemoAd, demoAdBody, demoAdHtml } from "../src/modules/adserver/demo-ads.js";
import { filterGeo } from "../src/modules/adserver/pipeline/filters/geo.js";
import { slotSizeKey } from "../src/modules/adserver/service/bid-response.js";
import { assertMatches, formNumber, normalizeGeo } from "../src/modules/adserver/utils/validate.js";
import { DEMO_AD_HTML } from "./fixtures/demo-ads-html.js";

/** A fixed ad, so later copy or colour edits of `DEMO_ADS` do not touch these strings. */
const PIN_AD: DemoAd = {
  name: "Pin",
  size: "300x250",
  active: true,
  minCpm: 1,
  maxCpm: 2,
  geo: [],
  headline: "Head & <b>",
  tagline: "Tag <i>",
  cta: "Go & buy",
  background: "#102030",
  accent: "#a0b0c0",
};

const BOX =
  "box-sizing:border-box;overflow:hidden;background:#102030;color:#ffffff;" +
  "font-family:Arial,sans-serif;display:flex;align-items:center;text-align:center;";
const ONE_LINE = "flex-direction:row;justify-content:space-between;gap:12px;padding:0 16px";
const STACKED = "flex-direction:column;justify-content:center;gap:10px;padding:16px";
const headline = (px: number) =>
  `<strong style="color:#a0b0c0;font-size:${px}px">Head &amp; &lt;b&gt;</strong>`;
const TAGLINE = '<span style="font-size:13px">Tag &lt;i&gt;</span>';
const BUTTON =
  '<span style="background:#a0b0c0;color:#1a1a1a;padding:6px 12px;border-radius:4px;' +
  'white-space:nowrap;font-weight:bold">Go &amp; buy</span>';

describe("demoAdHtml", () => {
  // Pinned output at the layout and tagline boundaries (h 45/46, 90/91)
  const cases: Array<[string, string]> = [
    [
      "300x45",
      `<div style="width:300px;height:45px;${BOX}${ONE_LINE}">${headline(16)}${BUTTON}</div>`,
    ],
    [
      "300x46",
      `<div style="width:300px;height:46px;${BOX}${ONE_LINE}">${headline(16)}${TAGLINE}${BUTTON}</div>`,
    ],
    [
      "300x90",
      `<div style="width:300px;height:90px;${BOX}${ONE_LINE}">${headline(16)}${TAGLINE}${BUTTON}</div>`,
    ],
    [
      "300x91",
      `<div style="width:300px;height:91px;${BOX}${STACKED}">${headline(20)}${TAGLINE}${BUTTON}</div>`,
    ],
    [
      "300x250",
      `<div style="width:300px;height:250px;${BOX}${STACKED}">${headline(20)}${TAGLINE}${BUTTON}</div>`,
    ],
  ];
  for (const [size, expected] of cases) {
    test(`${size}: layout, headline size and tagline`, () => {
      assert.equal(demoAdHtml({ ...PIN_AD, size }), expected);
    });
  }
});

describe("demoAdHtml of the demo set", () => {
  // The restore matches stored html: a changed byte deletes and recreates every set ad once
  test("the fixtures cover every entry of the set", () => {
    assert.deepEqual(Object.keys(DEMO_AD_HTML).sort(), DEMO_ADS.map((ad) => ad.name).sort());
  });
  for (const ad of DEMO_ADS) {
    test(`${ad.name}: byte for byte as before the shared slot layout`, () => {
      assert.equal(demoAdHtml(ad), DEMO_AD_HTML[ad.name]);
    });
  }
});

describe("demoAdBody", () => {
  test("an uncapped ad has no frequencyPerDay key at all; a capped one has it before html", () => {
    assert.equal("frequencyPerDay" in demoAdBody(PIN_AD), false);
    assert.deepEqual(Object.keys(demoAdBody(PIN_AD)), [
      "name",
      "sizes",
      "adType",
      "geo",
      "minCpm",
      "maxCpm",
      "html",
    ]);
    const capped = demoAdBody({ ...PIN_AD, frequencyPerDay: 3 });
    assert.deepEqual(Object.keys(capped), [
      "name",
      "sizes",
      "adType",
      "geo",
      "minCpm",
      "maxCpm",
      "frequencyPerDay",
      "html",
    ]);
    assert.equal(capped.frequencyPerDay, 3);
  });

  test("the body carries the ad's values and a copy of its geo list", () => {
    const ad = { ...PIN_AD, geo: ["UA"] };
    const body = demoAdBody(ad);
    assert.deepEqual(body, {
      name: "Pin",
      sizes: ["300x250"],
      adType: "banner",
      geo: ["UA"],
      minCpm: 1,
      maxCpm: 2,
      html: demoAdHtml(ad),
    });
    assert.notEqual(body.geo, ad.geo);
  });
});

describe("filterGeo", () => {
  const items = [
    { id: "ua", geo: ["UA"] },
    { id: "any", geo: [] },
    { id: "unset" },
    { id: "null", geo: null },
  ];
  const ids = (list: Array<{ id: string }>) => list.map((item) => item.id);

  test("no geo or an empty geo keeps every item", () => {
    assert.deepEqual(ids(filterGeo(items)), ["ua", "any", "unset", "null"]);
    assert.deepEqual(ids(filterGeo(items, "")), ["ua", "any", "unset", "null"]);
  });

  test("a geo keeps the items for it and the untargeted ones", () => {
    assert.deepEqual(ids(filterGeo(items, "UA")), ["ua", "any", "unset", "null"]);
    assert.deepEqual(ids(filterGeo(items, "US")), ["any", "unset", "null"]);
  });

  test("the match is case-sensitive: callers pass an upper-case code", () => {
    assert.deepEqual(ids(filterGeo(items, "ua")), ["any", "unset", "null"]);
  });
});

describe("normalizeGeo", () => {
  test("a list or a comma string becomes trimmed upper-case codes without blanks", () => {
    assert.deepEqual(normalizeGeo([" ua ", "", "us"]), ["UA", "US"]);
    assert.deepEqual(normalizeGeo(" ua,,us "), ["UA", "US"]);
    assert.deepEqual(normalizeGeo(""), []);
    assert.deepEqual(normalizeGeo([]), []);
    assert.deepEqual(normalizeGeo(undefined), []);
  });
});

describe("formNumber", () => {
  const cases: Array<[string | undefined, number | string | undefined]> = [
    [undefined, undefined],
    [" ", undefined],
    ["0", 0],
    [" 7 ", 7],
    // Current behaviour, pinned as is: the schema's numeric bounds reject it later
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["abc", "abc"],
    ["NaN", "NaN"],
  ];
  for (const [input, expected] of cases) {
    test(`${JSON.stringify(input)} → ${String(expected)}`, () => {
      assert.equal(formNumber(input), expected);
    });
  }
});

describe("assertMatches", () => {
  test("a matching value passes without an error", () => {
    assert.doesNotThrow(() => assertMatches(Type.Object({ a: Type.String() }), { a: "x" }));
  });

  test("an error at the root has no field prefix", () => {
    assert.throws(() => assertMatches(Type.Object({ a: Type.String() }), 5), {
      message: "Expected object",
      statusCode: 400,
    });
  });

  test("a nested field error is prefixed with its dotted path", () => {
    const schema = Type.Object({ a: Type.Object({ b: Type.String() }) });
    assert.throws(() => assertMatches(schema, { a: { b: 1 } }), {
      message: "a.b: Expected string",
      statusCode: 400,
    });
  });
});

describe("slotSizeKey", () => {
  type Sized = Parameters<typeof slotSizeKey>[0];

  /** The expression `slotSizeKey` replaced, kept verbatim as the reference answer. */
  function before(lineItem: Sized): string | undefined {
    const fallbackSize =
      (lineItem.creative.width ?? 0) > 0 && (lineItem.creative.height ?? 0) > 0
        ? `${lineItem.creative.width}x${lineItem.creative.height}`
        : "0x0";
    return Array.isArray(lineItem.sizes) && lineItem.sizes.length > 0
      ? lineItem.sizes[0]
      : fallbackSize;
  }

  const creatives: Array<Sized["creative"]> = [
    { width: 5, height: 7 },
    { width: 0, height: 7 },
    { width: 5, height: 0 },
    { width: null, height: null },
    { width: 5, height: null },
    {},
  ];
  const sizeLists: Array<[string, Partial<Pick<Sized, "sizes">>]> = [
    ["no sizes key", {}],
    ["no sizes", { sizes: [] }],
    ["a blank size", { sizes: [""] }],
    ["one size", { sizes: ["728x90"] }],
    ["two sizes", { sizes: ["320x50", "728x90"] }],
  ];
  for (const [label, sizes] of sizeLists) {
    for (const creative of creatives) {
      test(`${label}, creative ${JSON.stringify(creative)}: same key as before`, () => {
        const lineItem: Sized = { ...sizes, creative };
        assert.equal(slotSizeKey(lineItem), before(lineItem));
      });
    }
  }

  test("a stored value that is not an array falls back like before", () => {
    // The types promise an array; this pins the guard for a malformed document
    const lineItem: Sized = JSON.parse('{"sizes":"728x90","creative":{"width":5,"height":7}}');
    assert.equal(slotSizeKey(lineItem), "5x7");
    assert.equal(before(lineItem), "5x7");
    const noCreativeSize: Sized = JSON.parse('{"sizes":"728x90","creative":{}}');
    assert.equal(slotSizeKey(noCreativeSize), "0x0");
    assert.equal(before(noCreativeSize), "0x0");
  });

  test("the reference answers themselves", () => {
    assert.equal(before({ sizes: ["728x90"], creative: { width: 5, height: 7 } }), "728x90");
    assert.equal(before({ creative: { width: 5, height: 7 } }), "5x7");
    assert.equal(before({ sizes: [], creative: { width: 0, height: 7 } }), "0x0");
    assert.equal(before({ sizes: [""], creative: {} }), "");
  });
});
