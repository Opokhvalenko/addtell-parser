import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { extractArticle, type ParsedArticle } from "../src/modules/feed/articleExtract.js";

// What a page puts around a story and the reader does not need (ABE-R63): navigation,
// breadcrumbs, «Edit this page» links and list items with nothing in them. The other half of
// these tests is the story that must not go with them.

const URL_OF_PAGE = "https://site.example/dir/page";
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

/** An article holding a long paragraph (so the container is used) and `inner`. */
const story = (inner: string) => extract(`<body><article><p>${LONG}</p>${inner}</article></body>`);

function assertGone(article: ParsedArticle, word: string) {
  assert.ok(!article.html.includes(word), `html still has it: ${article.html.slice(-200)}`);
  assert.ok(
    !article.content.includes(word),
    `content still has it: ${article.content.slice(-200)}`,
  );
}

function assertKept(article: ParsedArticle, word: string) {
  assert.ok(article.html.includes(word), `html lost it: ${article.html.slice(-200)}`);
  assert.ok(article.content.includes(word), `content lost it: ${article.content.slice(-200)}`);
}

/** Runs `page` through the extractor and checks the time. */
function withinBound(page: string): ParsedArticle {
  const started = performance.now();
  const article = extract(page);
  const ms = performance.now() - started;
  assert.ok(ms < LINEAR_BOUND_MS, `${Math.round(ms)} ms`);
  return article;
}

describe("navigation and breadcrumbs leave the story", () => {
  const gone: Array<[string, string]> = [
    ["<nav>", "<nav><a href='/a'>Zebra</a></nav>"],
    ["role=navigation", "<div role='navigation'><a href='/a'>Zebra</a></div>"],
    ["role=NAVIGATION with spaces", "<div role=' NAVIGATION '>Zebra</div>"],
    ["a breadcrumb class", "<ul class='nav-Breadcrumbs x'><li>Zebra</li></ul>"],
    ["a breadcrumb label", "<div aria-label='Breadcrumb'>Zebra</div>"],
    [
      "a breadcrumb of 300 characters",
      `<div class='breadcrumb'>${"Zebra ".repeat(49)}Zebras</div>`,
    ],
    [
      "an indented breadcrumb of eight items",
      `<div class="breadcrumbs"><ul>${`\n${" ".repeat(24)}<li>\n${" ".repeat(28)}<a href="/a"><span>Zebra</span></a>\n${" ".repeat(24)}</li>`.repeat(8)}\n</ul></div>`,
    ],
    ["a nav longer than 300 characters", `<nav>${"Zebra ".repeat(100)}</nav>`],
    [
      "a breadcrumb whose <script> is long",
      `<div class='breadcrumb'><script>${"x".repeat(400)}</script>Zebra</div>`,
    ],
  ];
  for (const [name, markup] of gone) {
    test(`${name} is removed`, () => {
      const article = story(`${markup}<p>after</p>`);
      assertGone(article, "Zebra");
      assertKept(article, "after");
    });
  }

  test("the paragraph fallback does not bring a navigation paragraph back", () => {
    const article = extract(
      `<body><nav><p>Zebra</p></nav><section><p>${LONG}</p></section></body>`,
    );
    assertGone(article, "Zebra");
    assertKept(article, LONG.trim());
  });

  test("the metadata is read before the navigation goes", () => {
    const article = extract(
      `<body><nav><span class="author">Ann</span></nav><article><p>${LONG}</p></article></body>`,
    );
    assert.equal(article.author, "Ann");
  });
});

describe("the story does not leave with the navigation", () => {
  test("a wrapper named has-breadcrumbs with a long text stays", () => {
    assertKept(story(`<div class="has-breadcrumbs">Zebra ${LONG}${LONG}</div>`), "Zebra");
  });

  test("a breadcrumb of 301 characters stays", () => {
    assertKept(story(`<div class="breadcrumb">${"Zebra ".repeat(50)}x</div>`), "Zebra");
  });

  for (const tag of ["article", "main", "h1"]) {
    test(`a nav holding <${tag}> gives its content`, () => {
      const article = extract(`<body><nav><div><${tag}>Zebra ${LONG}</${tag}></div></nav></body>`);
      assertKept(article, "Zebra");
    });
  }

  test("an unclosed <nav> before <main> does not take the page", () => {
    assertKept(
      extract(`<body><nav><a href="/">Home</a><main><p>Zebra ${LONG}</p></main>`),
      "Zebra",
    );
  });

  for (const page of [
    '<body class="has-breadcrumbs"><p>Zebra</p></body>',
    '<body role="navigation"><p>Zebra</p></body>',
    '<body><article class="has-breadcrumbs"><p>Zebra</p></article></body>',
    '<body><div class="has-breadcrumbs"><main><p>Zebra</p></main></div></body>',
  ]) {
    test(`a short story stays: ${page}`, () => {
      assertKept(extract(page), "Zebra");
    });
  }
});

describe("edit links", () => {
  for (const phrase of [
    "Edit this page",
    "Edit page",
    "Edit on GitHub",
    "Edit this page on GitHub",
    "On this page",
    "\n  EDIT  <span>this\n page</span> ",
    "<b><i>Edit</i></b> this page",
  ]) {
    for (const tag of ["a", "button"]) {
      test(`<${tag}> ${JSON.stringify(phrase)} is removed`, () => {
        const article = story(
          `<${tag}><svg><title>icon</title></svg>${phrase}</${tag}><p>after</p>`,
        );
        assert.ok(!/edit|this/i.test(article.content.slice(LONG.length - 1)), article.content);
        assertKept(article, "after");
      });
    }
  }

  test("a link between separators is removed", () => {
    const article = story('<p>| <a href="/x">Edit this page</a> |</p>');
    assert.ok(article.html.endsWith("<p>|  |</p>"), article.html.slice(-60));
  });

  for (const markup of [
    "<h2>On this page</h2>",
    '<h2><a href="#x">On this page</a></h2>',
    "<p>On this page we explain it.</p>",
    '<p><a href="/x">On this page we explain it</a></p>',
    '<p><a href="/x">How to edit this page</a></p>',
    '<p>You can <a href="/x">edit this page</a>.</p>',
    '<p><a href="/x">Edit this page</a> if you see a mistake.</p>',
    '<p><a href="/x"><b><i>Edit this page</i></b> if you see a mistake</a></p>',
  ]) {
    test(`${markup} stays`, () => {
      assert.match(story(markup).content, /(on|edit) this page/i);
    });
  }
});

describe("list items with nothing in them", () => {
  const emptyItems: Array<[string, string]> = [
    ["nothing", "<li></li>"],
    ["spaces", "<li> &nbsp; </li>"],
    ["an icon link", '<li><a href="/x"><svg></svg></a></li>'],
    ["an icon that has a title", "<li><svg><title>icon</title></svg></li>"],
    ["an image without a source", '<li><img data-src="lazy.png" alt="i"></li>'],
    ["a list of empty items", "<li><ul><li></li></ul></li>"],
  ];
  for (const [name, item] of emptyItems) {
    test(`an item with ${name} is removed`, () => {
      const { html } = story(`<ul><li>one</li>${item}<li>two</li></ul>`);
      assert.ok(html.endsWith("<ul><li>one</li> <li>two</li></ul>"), html.slice(-120));
    });
  }

  test("an item with only an image stays", () => {
    const { html } = story('<ul><li><img src="/i.png" alt=""></li></ul>');
    assert.ok(
      html.endsWith('<ul><li><img src="https://site.example/i.png" alt=""></li></ul>'),
      html.slice(-120),
    );
  });

  test("an item with text only in a nested item stays", () => {
    const { html } = story("<ul><li><ul><li>deep</li></ul></li></ul>");
    assert.ok(html.endsWith("<ul><li><ul><li>deep</li></ul></li></ul>"), html.slice(-120));
  });
});

test("text inside an <svg> is not part of the story", () => {
  assertGone(story("<p>a <svg><title>Zebra</title><text>Zebra</text></svg> b</p>"), "Zebra");
});

describe("wide and deep pages stay within the bound", () => {
  test("500 nested reply links next to a million characters without a letter", () => {
    const open = '<span href="reply?1">'.repeat(500);
    const page = `<body><div>${open}reply${"</span>".repeat(500)}${"\u0300".repeat(1_000_000)}z</div></body>`;
    withinBound(page);
  });

  test("tens of thousands of empty list items", () => {
    const { html } = withinBound(
      `<body><article><p>${LONG}</p><ul>${"<li></li>".repeat(WIDE)}</ul></article></body>`,
    );
    assert.ok(html.endsWith("<ul></ul>"), html.slice(-60));
  });

  test("tens of thousands of breadcrumbs", () => {
    const article = withinBound(
      `<body><article><p>${LONG}</p>${'<b class="breadcrumb">Zebra</b>'.repeat(WIDE)}</article></body>`,
    );
    assertGone(article, "Zebra");
  });

  test("tens of thousands of nav elements, each with a heading", () => {
    const article = withinBound(
      `<body><article><p>${LONG}</p>${"<nav><h1>Zebra</h1></nav>".repeat(WIDE / 2)}</article></body>`,
    );
    assertKept(article, "Zebra");
  });

  const deep = (leaf: string) =>
    `<body><article>${'<div class="breadcrumb">'.repeat(500)}${leaf}${"</div>".repeat(500)}</article></body>`;

  test("500 nested breadcrumbs over one very wide node", () => {
    // Empty elements: only the node limit can stop the read before the short text at the end
    assertKept(withinBound(deep(`${"<i></i>".repeat(WIDE)}Zebra`)), "Zebra");
  });

  test("500 nested breadcrumbs over one very long whitespace text", () => {
    assertKept(withinBound(deep(`${" ".repeat(1_900_000)}Zebra`)), "Zebra");
  });
});

// The markup of a GitHub README: the diagram's source, and a «Loading» only a screen reader sees
const DIAGRAM =
  '<section class="js-render-needs-enrichment" data-type="mermaid" aria-label="mermaid rendered output container">' +
  '<div class="js-render-enrichment-target"><pre lang="mermaid" aria-label="Raw mermaid code">flowchart LR\n  P["Prompt"] --&gt; L1</pre></div>' +
  '<span class="js-render-enrichment-loader"><svg></svg><span class="sr-only">Loading</span></span></section>';
// The markup of a Hacker News comment
const REPLY =
  '<div class="reply"><p><font size="1"><u><a href="reply?id=51108663&amp;goto=item%3Fid%3D51108165%2351108663" rel="nofollow">reply</a></u></font></p></div>';

describe("diagram sources and reply links leave the story", () => {
  test("a GitHub diagram goes with its source and its loading text", () => {
    const article = story(`<p>before</p>${DIAGRAM}<p>after</p>`);
    for (const word of ["flowchart", "Prompt", "Loading"]) assertGone(article, word);
    assertKept(article, "before");
    assertKept(article, "after");
  });

  test("a Hacker News reply link goes", () => {
    const article = story(`<p>The comment.</p>${REPLY}`);
    assertGone(article, "reply");
    assertKept(article, "The comment.");
  });

  const kept: Array<[string, string, string]> = [
    [
      "a mermaid sample in ordinary code",
      '<pre><code class="language-mermaid">flowchart TD</code></pre>',
      "flowchart TD",
    ],
    ["a <pre lang=mermaid> alone", '<pre lang="mermaid">flowchart TD</pre>', "flowchart TD"],
    ["another data-type", '<section data-type="note">Zebra</section>', "Zebra"],
    ["«Loading» in code", "<pre><code><span>Loading</span>: state</code></pre>", "Loading"],
    [
      "«Loading» in a table cell",
      "<table><tr><td><p>Loading</p></td><td>x</td></tr></table>",
      "Loading",
    ],
    ["«reply» with another address", '<li><a href="/reference/reply">reply</a></li>', "reply"],
    ["a longer link text", '<p><a href="reply?id=1">reply to Ann</a></p>', "reply to Ann"],
    ["«reply» inside a sentence", '<p>You can <a href="reply?id=1">reply</a> here</p>', "reply"],
    ["«reply» at the end of a quote", '<p>“You can <a href="reply?id=1">reply</a></p>', "reply"],
    [
      "a wrapped «reply» inside a sentence",
      '<p>You can <u><a href="reply?id=1">reply</a></u> here</p>',
      "reply",
    ],
    ["«reply» in code", '<p>Type <code><a href="reply?id=1">reply</a></code> now</p>', "reply"],
    ["a longer page name", '<p><a href="reply-guide">reply</a></p>', "reply"],
    ["a reply address in a folder", '<p><a href="/forum/reply?id=1">reply</a></p>', "reply"],
    ["«Reply» with a capital", '<p><a href="reply?id=1">Reply</a></p>', "Reply"],
    ["a reply button", "<p><button>reply</button></p>", "reply"],
  ];
  for (const [name, markup, word] of kept) {
    test(`${name} stays`, () => assertKept(story(markup), word));
  }

  test("a page that is itself inside the diagram marker is not lost", () => {
    const article = extract(
      `<body data-type="mermaid"><article><p>Zebra ${LONG}</p></article></body>`,
    );
    assertKept(article, "Zebra");
  });
});
