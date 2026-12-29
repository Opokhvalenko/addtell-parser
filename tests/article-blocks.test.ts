import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { extractArticle, type ParsedArticle } from "../src/modules/feed/articleExtract.js";

// The layout a story keeps (ABE-R63): data tables, paragraphs made of <div>, and a break
// wherever the page starts a new block, so that no two words are glued together.

const URL_OF_PAGE = "https://site.example/dir/page";
// Ends with a space, so the break after it is already there and `tail` starts with the markup
const LONG = "Paragraph text long enough to pass the two hundred character floor. ".repeat(4);
/** Linear work on the wide pages below takes well under a second. */
const LINEAR_BOUND_MS = 3000;
/** Wide pages stay under the element cap, so they are parsed, not refused. */
const WIDE = 45_000;

function extract(page: string): ParsedArticle {
  const result = extractArticle(page, URL_OF_PAGE);
  if (!result.ok) assert.fail(`page refused: ${result.message}`);
  return result.article;
}

/** The article HTML of `inner`, without the long paragraph that makes the container used. */
function tail(inner: string): string {
  const { html } = extract(`<body><article><p>${LONG}</p>${inner}</article></body>`);
  const lead = `<p>${LONG}</p>`;
  assert.ok(html.startsWith(lead), html.slice(0, 400));
  return html.slice(lead.length);
}

/** The text of `inner` in the field `content`. */
function contentTail(inner: string): string {
  const { content } = extract(`<body><article><p>${LONG}</p>${inner}</article></body>`);
  assert.ok(content.startsWith(LONG), content.slice(0, 400));
  return content.slice(LONG.length);
}

function checkTails(rows: ReadonlyArray<readonly [name: string, source: string, html: string]>) {
  for (const [name, source, html] of rows) {
    test(name, () => assert.equal(tail(source), html));
  }
}

/** Runs `page` through the extractor and checks the time. */
function withinBound(page: string): ParsedArticle {
  const started = performance.now();
  const article = extract(page);
  const ms = performance.now() - started;
  assert.ok(ms < LINEAR_BOUND_MS, `${Math.round(ms)} ms`);
  return article;
}

describe("data tables are kept", () => {
  checkTails([
    [
      "rows and cells, with a space between them",
      "<table><tr><th>Name</th><th>Size</th></tr><tr><td>nix</td><td>153</td></tr></table>",
      "<table><tbody><tr><th>Name</th> <th>Size</th></tr> <tr><td>nix</td> <td>153</td></tr></tbody></table>",
    ],
    [
      "caption, head, body and foot",
      "<table><caption>C</caption><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>c</td><td>d</td></tr></tbody><tfoot><tr><td>e</td><td>f</td></tr></tfoot></table>",
      "<table><caption>C</caption> <thead><tr><th>a</th> <th>b</th></tr></thead> <tbody><tr><td>c</td> <td>d</td></tr></tbody> <tfoot><tr><td>e</td> <td>f</td></tr></tfoot></table>",
    ],
    [
      "an empty cell stays, so the columns do not move",
      "<table><tr><td>a</td><td></td><td>b</td></tr></table>",
      "<table><tbody><tr><td>a</td> <td></td><td>b</td></tr></tbody></table>",
    ],
    [
      "whitespace of the page is not doubled",
      "<table>\n<tr>\n<td>a</td>\n<td>b</td>\n</tr>\n</table>",
      "<table>\n<tbody><tr>\n<td>a</td>\n<td>b</td>\n</tr>\n</tbody></table>",
    ],
    [
      "only colspan and rowspan of 2 to 100 are kept",
      `<table style="x" class="y" onclick="z()"><tr onclick="z()"><td colspan="2" style="x" onclick="z()">a</td><th rowspan="100" scope="col">b</th><td colspan="1">c</td><td colspan="101">d</td></tr></table>`,
      `<table><tbody><tr><td colspan="2">a</td> <th rowspan="100">b</th> <td>c</td> <td>d</td></tr></tbody></table>`,
    ],
    [
      "a span that is not a plain whole number is removed",
      `<table><tr><td colspan="1000000">a</td><td colspan="x">b</td><td rowspan="0">c</td><td rowspan="-2">d</td><td colspan="2.5">e</td><td colspan="1e1">f</td><td colspan="">g</td></tr></table>`,
      "<table><tbody><tr><td>a</td> <td>b</td> <td>c</td> <td>d</td> <td>e</td> <td>f</td> <td>g</td></tr></tbody></table>",
    ],
    [
      "a span on another tag is removed",
      `<table colspan="3"><tr rowspan="3"><td>a</td><td><p colspan="3">b</p></td></tr></table>`,
      "<table><tbody><tr><td>a</td> <td><p>b</p></td></tr></tbody></table>",
    ],
    [
      "a cell is cleaned like the rest of the story",
      `<table><tr><td>a<script>x()</script></td><td><a href="javascript:x()" onclick="x()">b</a><img src="data:x" onerror="x()"></td></tr></table>`,
      "<table><tbody><tr><td>a</td> <td><a>b</a></td></tr></tbody></table>",
    ],
  ]);

  for (const tag of ["thead", "tfoot"]) {
    test(`a <${tag}> chosen as the container keeps its rows`, () => {
      const rows = `<tr><td>${LONG}</td><td>b</td></tr>`;
      const { html } = extract(`<body><table><${tag} id="content">${rows}</${tag}></table></body>`);
      assert.equal(html, `<table><${tag}>${rows}</${tag}></table>`);
    });
  }

  for (const [tag, page] of [
    ["table", `<table id="content"><tr><td>${LONG}</td><td>b</td></tr></table>`],
    ["tbody", `<table><tbody id="content"><tr><td>${LONG}</td><td>b</td></tr></tbody></table>`],
    ["tr", `<table><tr id="content"><td>${LONG}</td><td>b</td></tr></table>`],
  ] as const) {
    test(`a <${tag}> chosen as the container keeps its rows`, () => {
      const { html, content } = extract(`<body>${page}</body>`);
      assert.equal(html, `<table><tbody><tr><td>${LONG}</td><td>b</td></tr></tbody></table>`);
      assert.equal(content, `${LONG}b`);
    });
  }

  test("a cell chosen as the container gives its content", () => {
    const { html } = extract(
      `<body><table><tr><td id="content"><p>${LONG}</p>x</td><td>menu</td></tr></table></body>`,
    );
    assert.equal(html, `<p>${LONG}</p>x`);
  });
});

describe("layout tables give their content", () => {
  checkTails([
    [
      "role=presentation",
      `<table role="presentation"><tr><td>a</td><td>b</td></tr></table>`,
      "a b",
    ],
    ["role=NONE with spaces", `<table role=" NONE "><tr><td>a</td><td>b</td></tr></table>`, "a b"],
    ["one column", "<table><tr><td>a</td></tr><tr><td>b</td></tr></table>", "a b"],
    [
      "a table inside: only the inner one is data",
      "<table><tr><td>a</td><td><table><tr><td>b</td><td>c</td></tr></table></td></tr></table>",
      "a <table><tbody><tr><td>b</td> <td>c</td></tr></tbody></table>",
    ],
    [
      "a caption and head of a layout table go with it",
      `<table role="none"><caption>C</caption><thead><tr><th>a</th><th>b</th></tr></thead></table>`,
      "C a b",
    ],
    [
      "text-only <div> in its cells become paragraphs",
      "<table><tr><td><div>a</div><div>b</div></td></tr></table>",
      "<p>a</p> <p>b</p>",
    ],
    ["a cell outside any table", "<math><td>a</td><td>b</td></math>", "a b"],
  ]);
});

describe("a text-only <div> becomes a paragraph", () => {
  checkTails([
    ["plain text", `<div class="x" onclick="y()">a</div><div>b</div>`, "<p>a</p> <p>b</p>"],
    [
      "with inline markup and a line break",
      `<div>a <b>b</b><br><a href="#c">c</a></div>`,
      `<p>a <b>b</b><br><a href="#c" target="_blank" rel="noopener noreferrer nofollow">c</a></p>`,
    ],
    ["only the innermost one", "<div>x<div>a</div>y<div>b</div></div>", "x <p>a</p> y <p>b</p>"],
    ["not one that holds a block", "<div>x<ul><li>a</li></ul></div>", "x <ul><li>a</li></ul>"],
    ["not one that holds a rule", "<div>x<hr>y</div>", "x <hr>y"],
    ["with its text only in inline markup", "<div><b><i>a</i></b></div>", "<p><b><i>a</i></b></p>"],
    [
      "not one that holds a block deep inside",
      "<div>x<b><i><ul><li>a</li></ul></i></b></div>",
      "x<b><i> <ul><li>a</li></ul></i></b>",
    ],
    [
      "a block in a dropped element does not count",
      "<div>a<svg><foreignObject><p>z</p></foreignObject></svg></div>",
      "<p>a</p>",
    ],
    [
      "not one with no text",
      `<div> &nbsp;<img src="/i.png"></div>`,
      ' &nbsp;<img src="https://site.example/i.png">',
    ],
    ["not one whose only text is a script", "<div><script>x()</script></div>b", "b"],
    [
      "inside a blockquote",
      "<blockquote><div>a</div></blockquote>",
      "<blockquote><p>a</p></blockquote>",
    ],
    ["inside a figure", "<figure><div>a</div></figure>", "<figure><p>a</p></figure>"],
  ]);

  for (const tag of ["h1", "h2", "h3", "h4", "h5", "h6", "pre", "a", "figcaption"]) {
    test(`not inside <${tag}>`, () => {
      const html = tail(`<${tag}><span><div>a</div></span></${tag}>`);
      assert.equal(html, `<${tag}>a</${tag}>`);
    });
  }
  checkTails([
    ["not inside <li>", "<ul><li><div>a</div></li></ul>", "<ul><li>a</li></ul>"],
    [
      "not inside a kept cell or caption",
      "<table><caption><div>C</div></caption><tr><th><div>a</div></th><td><div>b</div></td></tr></table>",
      "<table><caption>C</caption> <tbody><tr><th>a</th> <td>b</td></tr></tbody></table>",
    ],
  ]);

  test("not inside <p>, which quirks mode lets a table keep open", () => {
    const html = tail("<p>x<table><tr><td><div>a</div></td></tr></table></p>");
    assert.equal(html, "<p>x a</p>");
  });
});

describe("a break stands at every block edge", () => {
  checkTails([
    ["between kept blocks", "<p>a</p><p>b</p><h2>c</h2>", "<p>a</p> <p>b</p> <h2>c</h2>"],
    ["between list items", "<ul><li>a</li><li>b</li></ul>", "<ul><li>a</li> <li>b</li></ul>"],
    [
      "between unwrapped blocks",
      "<dl><dt>a</dt><dd>b</dd></dl><details><summary>c</summary>d</details>e",
      "a b c d e",
    ],
    ["before a block and after it", "a<p>b</p>c", "a <p>b</p> c"],
    ["after a rule", "a<hr>b", "a <hr>b"],
    [
      "none where whitespace stands",
      "<p>a</p>\n<p>b </p><p>c</p><p> d</p>",
      "<p>a</p>\n<p>b </p><p>c</p><p> d</p>",
    ],
    [
      "none between inline neighbours",
      "<p><span>a</span><b>b</b><i>c</i></p>",
      "<p>a<b>b</b><i>c</i></p>",
    ],
    [
      "outside a link that holds the block",
      `<a><div>a</div></a><a><div>b</div></a>c`,
      "<a>a</a> <a>b</a> c",
    ],
    [
      "before an image that follows a block",
      `<div>a</div><img src="/i.png">b`,
      `<p>a</p> <img src="https://site.example/i.png">b`,
    ],
    [
      "across an empty item that is removed",
      "<ul><li>a</li><li> </li><li>b</li></ul>",
      "<ul><li>a</li> <li>b</li></ul>",
    ],
    [
      "across an item with only a line break",
      "<ul><li>a</li><li><br></li><li>b</li></ul>",
      "<ul><li>a</li> <li>b</li></ul>",
    ],
    ["where navigation was removed", "a<nav>Home</nav>b", "a b"],
    ["where a breadcrumb was removed", `a<div class="breadcrumb">Home</div>b`, "a b"],
    ["where an empty item outside a list was", "a<li></li>b", "a b"],
    ["none at the end", "<section><p>a</p></section>", "<section><p>a</p></section>"],
  ]);

  test("the text of the story has the same breaks, and one for <br>", () => {
    const source =
      "<div>a</div><div>b</div><p>c<br>d</p><table><tr><td>e</td><td>f</td></tr></table>";
    assert.equal(contentTail(source), "a b c d e f");
  });

  test("the paragraph fallback has them too", () => {
    const { html, content } = extract(
      "<body><section><p>one<br>two</p><p>x<table><tr><td>y</td><td>z</td></tr></table></p></section></body>",
    );
    assert.equal(html, "<p>one two</p> <p>x y z</p>");
    assert.equal(content, "one two x y z");
  });

  test("a page with neither container nor paragraphs has them in its text", () => {
    const { content } = extract(
      "<body><section>a<br>b<ul><li>c</li><li>d</li></ul></section></body>",
    );
    assert.equal(content, "a b c d");
  });

  test("the 200 characters are measured with the breaks", () => {
    // 100 one-letter items: 100 characters glued, 199 with breaks; one more item passes 200
    const list = (items: number) =>
      extract(`<body><article><ul>${"<li>x</li>".repeat(items)}</ul></article><p>para</p></body>`);
    assert.equal(list(100).html, "<p>para</p>");
    assert.equal(list(101).html.slice(0, 13), "<ul><li>x</li");
  });
});

describe("buttons and links that touch are kept apart", () => {
  const link = (text: string) =>
    `<a href="https://site.example/" target="_blank" rel="noopener noreferrer nofollow">${text}</a>`;

  checkTails([
    [
      "buttons",
      "<p><button>Post</button><button>Copy <b>link</b></button></p>",
      "<p>Post Copy <b>link</b></p>",
    ],
    ["a button and the text around it", "<p>a<button>b</button>c</p>", "<p>a b c</p>"],
    [
      "a <div> with text and a button is still a paragraph",
      "<div>a<button>b</button></div>c",
      "<p>a b</p> c",
    ],
    [
      "links",
      `<p><a href="/">Post</a><a href="/">Email</a></p>`,
      `<p>${link("Post")} ${link("Email")}</p>`,
    ],
    ["three links", "<p><a>a</a><a>b</a><a>c</a></p>", "<p><a>a</a> <a>b</a> <a>c</a></p>"],
    [
      "links that end and start with a digit",
      "<p><a>1</a><a>2</a></p>",
      "<p><a>1</a> <a>2</a></p>",
    ],
    [
      "links in another script",
      "<p><a>привіт</a><a>їжак</a></p>",
      "<p><a>привіт</a> <a>їжак</a></p>",
    ],
    [
      "a letter written as two characters",
      "<p><a>cafe\u0301</a><a>b</a></p>",
      "<p><a>cafe\u0301</a> <a>b</a></p>",
    ],
    [
      "a letter outside the basic plane",
      "<p><a>\u{20000}</a><a>\u{20000}</a></p>",
      "<p><a>\u{20000}</a> <a>\u{20000}</a></p>",
    ],
    [
      "links with markup inside and around them",
      "<p><i><a><b>a</b></a></i><span><a><b>b</b></a></span></p>",
      "<p><i><a><b>a</b></a></i> <a><b>b</b></a></p>",
    ],
    [
      "links with only invisible elements between them",
      "<p><a>a</a><svg><title>x</title></svg><!-- c --><a></a><a>b</a></p>",
      "<p><a>a</a><!-- c --> <a>b</a></p>",
    ],
    [
      "links with an image that is removed between them",
      '<p><a>a</a><img src="data:x"><a>b</a></p>',
      "<p><a>a</a> <a>b</a></p>",
    ],
  ]);

  for (const [name, source] of [
    ["a link inside a word", "<p>сло<a>во</a>м</p>"],
    ["a link after a word", "<p>слово<a>ми</a></p>"],
    ["other inline elements", "<p><b>a</b><i>b</i><code>c</code></p>"],
    ["a link next to another inline element", "<p><a>a</a><b>b</b><a>c</a></p>"],
    ["text between two links", "<p><a>a</a>b<a>c</a></p>"],
    ["whitespace inside the first link", "<p><a>a </a><a>b</a></p>"],
    ["whitespace inside the second link", "<p><a>a</a><a> b</a></p>"],
    ["whitespace between the links", "<p><a>a</a>\n<a>b</a></p>"],
    ["a line break between the links", "<p><a>a</a><br><a>b</a></p>"],
    ["punctuation at the end of the first link", "<p><a>a/</a><a>b</a></p>"],
    ["punctuation at the start of the second link", "<p><a>a</a><a>(b)</a></p>"],
    ["one link in several parts", "<p><a>a<b>b</b>c</a></p>"],
    ["links in code", "<pre><a>a</a><a>b</a></pre>"],
  ] as const) {
    test(`no space: ${name}`, () => assert.equal(tail(source), source));
  }

  test("the text of the story has the same spaces", () => {
    assert.equal(contentTail("<button>a</button><button>b</button><a>c</a><a>d</a>"), "a b c d");
  });

  test("links with an icon before the word are apart in the text", () => {
    assert.equal(contentTail('<a><img src="/a.png">a</a><a><img src="/b.png">b</a>'), "a b");
  });

  test("the paragraph fallback has them too", () => {
    const { html } = extract(
      "<body><section><p><a>a</a><a>b</a><button>c</button>d</p></section></body>",
    );
    assert.equal(html, "<p>a b c d</p>");
  });
});

describe("code keeps its lines", () => {
  checkTails([
    [
      "lines made of <div>, the second one indented",
      "<pre><div>a</div><div>  b</div></pre>",
      "<pre>a\n  b</pre>",
    ],
    [
      "lines made of <div> inside <code>, and text around the block",
      `x<pre class="p"><code class="c"><div>a</div><div>b</div></code></pre>y`,
      `x <pre class="p"><code class="c">a\nb</code></pre> y`,
    ],
    [
      "indentation in its own element",
      "<pre><div>a</div><span>  </span>b</pre>",
      "<pre>a\n  b</pre>",
    ],
    ["indentation in its own text", "<pre><div>a</div>  <div>b</div></pre>", "<pre>a\n  b</pre>"],
    [
      "real newlines are not doubled",
      "<pre><div>a\n</div><div>b</div>\n<div>c</div></pre>",
      "<pre>a\nb\nc</pre>",
    ],
    [
      "nor is a <br>",
      "<pre><div>a<br></div><div>b</div><br><div>c</div></pre>",
      "<pre>a<br>b<br>c</pre>",
    ],
    [
      "a button does not break its line",
      "<pre><code>const <button>x</button> = <button>1</button>;</code></pre>",
      "<pre><code>const x = 1;</code></pre>",
    ],
    ["plain code is unchanged", "<pre>a\n\n  <b>b</b>c\n</pre>", "<pre>a\n\n  <b>b</b>c\n</pre>"],
  ]);
});

describe("wide pages stay within the bound", () => {
  const wide = (inner: string) =>
    withinBound(`<body><article><p>${LONG}</p>${inner}</article></body>`);

  test("tens of thousands of list items", () => {
    const { content } = wide(`<ul>${"<li>x</li>".repeat(WIDE)}</ul>`);
    assert.equal(content.length, LONG.length + 2 * WIDE - 1);
  });

  test("tens of thousands of cells", () => {
    const { html, content } = wide(`<table><tr>${"<td>x</td>".repeat(WIDE)}</tr></table>`);
    assert.equal(html.split("<td>").length - 1, WIDE);
    assert.equal(content.length, LONG.length + 2 * WIDE - 1);
  });

  test("tens of thousands of links that touch", () => {
    const { content } = wide(`<p>${"<a>x</a>".repeat(WIDE)}</p>`);
    assert.equal(content.length, LONG.length + 2 * WIDE - 1);
  });

  test("tens of thousands of text-only <div>", () => {
    const { html } = wide("<div>x</div>".repeat(WIDE));
    assert.equal(html.split("<p>").length - 2, WIDE);
  });

  test("500 nested blocks over one very wide node", () => {
    const { html } = withinBound(
      `<body><article>${"<blockquote>".repeat(500)}${"<i>x</i>".repeat(WIDE)}</article></body>`,
    );
    assert.equal(html.split("<i>").length - 1, WIDE);
  });

  test("one very long whitespace text between two blocks", () => {
    const { html } = wide(`<p>a</p>${" ".repeat(1_900_000)}<p>b</p>`);
    assert.equal(html.length, `<p>${LONG}</p><p>a</p><p>b</p>`.length + 1_900_000);
  });
});
