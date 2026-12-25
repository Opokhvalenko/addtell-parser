import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { getAdMarkup } from "../src/modules/adserver/service/bid-response.js";

const W = 300;
const H = 250;

describe("getAdMarkup (BE14-14)", () => {
  test("a creative-image URL is unchanged", () => {
    const url = `/api/creative-images/${randomUUID()}`;
    assert.equal(
      getAdMarkup({ creative: { url } }, W, H),
      `<img src="${url}" width="${W}" height="${H}" alt="">`,
    );
  });

  test('a URL with " or < cannot leave the src attribute', () => {
    const markup = getAdMarkup(
      { creative: { url: '/x" onerror="alert(1)"><script>alert(2)</script>' } },
      W,
      H,
    );
    assert.equal(
      markup,
      `<img src="/x&quot; onerror=&quot;alert(1)&quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;" width="${W}" height="${H}" alt="">`,
    );
    assert.doesNotMatch(markup, /<script/i);
  });

  test("a single quote is escaped too", () => {
    assert.match(
      getAdMarkup({ creative: { url: "/x' onerror='alert(1)" } }, W, H),
      /src="\/x&#39; onerror=&#39;alert\(1\)"/,
    );
  });

  test("an & in a URL becomes &amp; (valid HTML, the same URL for the browser)", () => {
    assert.match(getAdMarkup({ creative: { url: "/a?x=1&y=2" } }, W, H), /src="\/a\?x=1&amp;y=2"/);
  });

  test("an HTML creative is passed through as stored, and wins over a URL", () => {
    const html = '<a href="https://shop.test/?a=1&b=2"><b>Sale</b></a>';
    assert.equal(getAdMarkup({ creative: { html, url: "/ignored" } }, W, H), html);
  });

  test("no html and no url → empty markup", () => {
    assert.equal(getAdMarkup({ creative: { html: "", url: null } }, W, H), "");
  });
});
