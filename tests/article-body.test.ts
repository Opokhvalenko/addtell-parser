import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { extractArticle, type ParsedArticle } from "../src/modules/feed/articleExtract.js";

// A page that names the text of its story (class `prose`, `articleBody`…) is read from there:
// the share buttons, author, related lists and adverts around it go. The other half of these
// tests is what must stay: the story's own words and pictures that stand outside that element.

const URL_OF_PAGE = "https://site.example/dir/page";
/** Linear work on the wide pages below takes well under a second. */
const LINEAR_BOUND_MS = 3000;
/** Wide pages stay under the element cap, so they are parsed, not refused. */
const WIDE = 45_000;
const BODY_TEXT = "The story itself tells what happened and why it matters to readers. ".repeat(40);
const BODY = `<div class="prose"><p>${BODY_TEXT}</p></div>`;
/** Goes from around every body below: it shows that the page was narrowed. */
const JUNK = "<div>Share Quokka</div>";

function extract(page: string): ParsedArticle {
  const result = extractArticle(page, URL_OF_PAGE);
  if (!result.ok) assert.fail(`page refused: ${result.message}`);
  return result.article;
}

const story = (inner: string) => extract(`<body><article>${inner}</article></body>`);

function assertGone(article: ParsedArticle, word: string) {
  assert.ok(
    !article.html.includes(word),
    `html still has «${word}»: ${article.html.slice(0, 300)}`,
  );
  assert.ok(!article.content.includes(word), `content still has «${word}»`);
}

function assertKept(article: ParsedArticle, word: string) {
  assert.ok(article.html.includes(word), `html lost «${word}»: ${article.html.slice(0, 300)}`);
  assert.ok(article.content.includes(word), `content lost «${word}»`);
}

/** Runs `page` through the extractor and checks the time. */
function withinBound(page: string): ParsedArticle {
  const started = performance.now();
  const article = extract(page);
  const ms = performance.now() - started;
  assert.ok(ms < LINEAR_BOUND_MS, `${Math.round(ms)} ms`);
  return article;
}

/** `length` characters without a sentence end: filler that is a short piece in small parts. */
const letters = (length: number) => "x".repeat(length);
/** Short pieces of `length` characters together, the first one holding a word to look for. */
function pieces(length: number): string {
  const word = "Quokka";
  const rest = length - word.length;
  const parts = [word, ...Array.from({ length: Math.floor(rest / 30) }, () => letters(30))];
  return [...parts, letters(rest % 30)].map((part) => `<div>${part}</div>`).join("");
}

describe("the pieces around a story's body go", () => {
  const RELATED = `<section><h3><b>Related</b><span>·</span><span>most recent</span></h3><ol><li><a href="/a"><span>01</span><span>Shawee never had a farewell hackathon</span><span>AI<!-- --> · 1 min</span></a></li></ol></section>`;
  const PAGE = `<header><div><div><div><a href="/section/ai">AI</a><span><i></i>ARTICLE</span></div>
    <p><i></i><time>December 25, 2026</time><span>4 min read</span></p>
    <h1><span>The Magician Who Fools Robots</span></h1></div>
    <div><a href="/author/t"><img src="/face.jpg" width="48"></a><span><span><a href="/author/t">Thiago Caboclo Pereira</a><span>Author</span></span></span></div>
    <div><button type="button"><span>🔊</span> <!-- -->Listen to this piece</button><button type="button"><span>👏</span></button></div>
    <div><a href="#"></a><button type="button"><span>Copy link</span></button></div></div></header>
    <figure><span><img src="/main.jpg"></span><figcaption>Image: Thiago</figcaption></figure>
    <div><div><aside>${RELATED}<a href="/news">See everything published today<!-- --> <span>→</span></a></aside>
    <aside><a href="/c?k=1"><img width="300" src="/advert.png"></a><span>Advertisement</span></aside></div>
    <div class="prose"><section><div><span>Article · AI</span></div><p>A honeypot in the form of a game.</p></section><p>${BODY_TEXT}</p>
    <p><em>Originally published on the <a href="https://thiper.example/">author's blog</a>.</em></p></div></div>
    <div><p>Useful? Send it to someone who needs it</p><button>Send</button></div>
    <div><a href="/author/t">Follow author</a></div><aside>${RELATED}</aside>`;

  test("every listed piece of the imasters page is gone, the advert included", () => {
    const article = story(PAGE);
    for (const piece of [
      "ARTICLE",
      "December 25",
      "min read",
      "Caboclo",
      "Listen",
      "Copy link",
      "Related",
      "Shawee",
      "See everything",
      "Advertisement",
      "Useful?",
      "Send",
      "Follow author",
    ])
      assertGone(article, piece);
    for (const picture of ["advert.png", "face.jpg"])
      assert.ok(!article.html.includes(picture), `${picture} is still there`);
  });

  test("its headline, main picture, caption and whole text stay", () => {
    const article = story(PAGE);
    for (const piece of [
      "The Magician Who Fools Robots",
      "Image: Thiago",
      "Article · AI",
      "A honeypot in the form of a game.",
      BODY_TEXT.trim(),
      "Originally published on the",
    ])
      assertKept(article, piece);
    assert.ok(article.html.includes("/main.jpg"), "the main picture is lost");
  });

  const names = [
    "prose",
    "entry-content",
    "post-content",
    "article-content",
    "article-body",
    "article__body",
    "article__content",
    "post-body",
    "story-body",
    "available-content",
    "e-content",
  ].map((name) => `class="wide ${name} x"`);
  for (const attr of [...names, 'itemprop="articleBody"', 'itemprop="text articleBody"']) {
    test(`a body named by ${attr}`, () => {
      const article = story(`${JUNK}<div ${attr}><p>${BODY_TEXT}</p></div>`);
      assertGone(article, "Quokka");
      assertKept(article, BODY_TEXT.trim());
    });
  }

  const gone: Array<[string, string]> = [
    ["a date", "<p>December 28, Quokka</p>"],
    ["loose text", "Quokka"],
    ["a long link", `<a href="/x">Quokka ${letters(120)}.</a>`],
    ["a long sentence of links", `<p><a href="/x">Quokka ${letters(120)}</a> and more words.</p>`],
    [
      "a sentence with exactly half of it in a link",
      `<p><a href="/x">Quokka${letters(54)}</a>${letters(59)}.</p>`,
    ],
    ["a sentence inside a link card", `<a href="/x"><p>Quokka ${letters(120)}.</p></a>`],
    ["a long aside", `<aside><p>Quokka ${letters(120)}.</p></aside>`],
    ["a related block", `<div class="x Related"><p>Quokka ${letters(120)}.</p></div>`],
    ["a list of links", '<ul><li><a href="/x">Quokka and friends</a></li><li>x</li></ul>'],
    ["a list with a button", "<ul><li>Quokka is long enough</li><li><button>x</button></li></ul>"],
    ["39 characters with spaces in tags", `<p>Quokka${letters(30)} <b> x</b>.</p>`],
    ["a word beside a picture", '<a href="/x"><img src="/z.jpg">Quokka</a>'],
    ["39 characters with a full stop", `<p>Quokka${letters(32)}.</p>`],
    ["99 characters without a full stop", `<p>Quokka${letters(93)}</p>`],
  ];
  for (const [name, markup] of gone) {
    test(`${name} goes, before and after the body`, () => {
      for (const page of [`${markup}${BODY}`, `${BODY}${markup}`]) {
        const article = story(page);
        assertGone(article, "Quokka");
        assertKept(article, BODY_TEXT.trim());
      }
    });
  }

  test("a list of icons with no text or picture goes", () => {
    const icons = '<ul><li><a href="/x"><svg></svg></a></li></ul>';
    assert.ok(!story(`${icons}${BODY}`).html.includes("<ul"), "an empty list is left");
  });

  test("a heading after the body goes", () => {
    assertGone(story(`${BODY}<h3>Quokka</h3>`), "Quokka");
  });
});

describe("the story outside its body stays", () => {
  const kept: Array<[string, string, string]> = [
    ["a lead paragraph", `<p>Zebra ${letters(100)}</p>`, "Zebra"],
    ["40 characters with a full stop", `<p>Zebra${letters(34)}.</p>`, "Zebra"],
    ["40 characters ending with an ellipsis", `<p>Zebra${letters(34)}…</p>`, "Zebra"],
    ["40 characters ending with a question", `<p>Zebra${letters(34)}?</p>`, "Zebra"],
    ["a sentence ending with a quote mark", `<p>“Zebra${letters(34)}!”</p>`, "Zebra"],
    ["a sentence in single quotes", `<p>'Zebra${letters(34)}.'</p>`, "Zebra"],
    ["a sentence in angle quotes", `<p>«Zebra${letters(34)}.»</p>`, "Zebra"],
    ["100 characters without a full stop", `<p>Zebra${letters(95)}</p>`, "Zebra"],
    ["a loose sentence", `Zebra went to the river and drank for an hour.`, "Zebra"],
    [
      "every word of a loose sentence with tags in it",
      "The animal went to the <b>Zebra</b> river and<br>drank for an hour.",
      "<b>Zebra</b>",
    ],
    [
      "every word of a sentence with a picture in it",
      '<p>The <i>Zebra</i> went to the river <img src="/smile.png"> and drank for an hour.</p>',
      "<i>Zebra</i>",
    ],
    [
      "a sentence with a little less than half of it in a link",
      `<p><a href="/x">Zebra${letters(54)}</a>${letters(60)}.</p>`,
      "Zebra",
    ],
    [
      "a block of another class with «related» in it",
      '<div class="unrelated"><p>A long word after another makes this Zebra line.</p></div>',
      "Zebra",
    ],
    ["a short definition list", "<dl><dt>Zebra</dt><dd>An animal</dd></dl>", "Zebra"],
    ["a sentence with a double quote at the end", `<p>"Zebra${letters(34)}."</p>`, "Zebra"],
    ["a sentence with an apostrophe at the end", `<p>‘Zebra${letters(34)}.’</p>`, "Zebra"],
    ["a sentence in brackets", `<p>(Zebra${letters(34)}.)</p>`, "Zebra"],
    ["a sentence with a short link", `<p>Zebra ${letters(60)} <a href="/x">here</a>.</p>`, "here"],
    [
      "a sentence that starts with a link",
      '<p><a href="/x">Zebra</a> went to the river and drank for an hour.</p>',
      "Zebra",
    ],
    [
      "a sentence with a button in it",
      "<p>Press the <button>Zebra</button> key to open the list of files.</p>",
      "Zebra",
    ],
    [
      "every word of a loose sentence with a button in it",
      "Press the <button>Zebra</button> key, then drag the file onto the window.",
      "Press the <button>Zebra</button> key".replace(/<.?button>/g, ""),
    ],
    [
      "a paragraph that ends with a button",
      `<p>To keep the file ${letters(80)} press <button>Zebra</button></p>`,
      "Zebra",
    ],
    [
      "a list of pictures",
      '<ul><li><img src="/zebra.jpg"></li><li><a href="/b"><img src="/b.jpg"></a></li></ul>',
      "/zebra.jpg",
    ],
    [
      "a loose sentence next to a button",
      "Zebra went to the river and drank for an hour.<button>Quokka</button>",
      "Zebra",
    ],
    ["a «Key points» list", "<ul><li>Zebra</li><li>More <a href='/x'>of it</a></li></ul>", "of it"],
    ["a short code sample", "<pre>npm i zebra</pre>", "npm i zebra"],
    ["a short table", "<table><tr><td>Zebra</td><td>1</td></tr></table>", "Zebra"],
    ["a short quote", "<blockquote>Zebra</blockquote>", "Zebra"],
    ["a caption", '<figure><img src="/z.jpg"><figcaption>Zebra</figcaption></figure>', "Zebra"],
    ["the headline", "<h1>Zebra</h1>", "Zebra"],
    [
      "footnotes that are not mostly links",
      '<ol><li>Zebra, The book of stripes, page 12 <a href="#r1">back</a></li></ol>',
      "stripes",
    ],
  ];
  for (const [name, markup, word] of kept) {
    test(`${name}, before and after the body`, () => {
      for (const page of [`${markup}${JUNK}${BODY}`, `${BODY}${JUNK}${markup}`]) {
        const article = story(page);
        assertGone(article, "Quokka");
        assert.ok(article.html.includes(word), `lost: ${article.html.slice(-300)}`);
      }
    });
  }

  for (const level of [2, 3, 6]) {
    test(`a short h${level} before the body stays`, () => {
      assertKept(story(`${JUNK}<div><h${level}>Zebra</h${level}></div>${BODY}`), "Zebra");
    });
  }

  test("a short <p class=subtitle> before the body stays, after it goes", () => {
    const subtitle = '<p class="post-meta subtitle">How a Zebra drinks</p>';
    assertKept(story(`${JUNK}<div>${subtitle}</div>${BODY}`), "How a Zebra drinks");
    assertGone(story(`${BODY}<div>${subtitle}</div>`), "Zebra");
  });

  const notSubtitles: Array<[string, string]> = [
    ["another class with «subtitle» in it", '<p class="newsletter-subtitle">Zebra by mail</p>'],
    ["another element", '<div class="subtitle">Zebra by mail</div>'],
    ["one mostly in links", '<p class="subtitle"><a href="/x">Zebra by</a> mail</p>'],
  ];
  for (const [name, markup] of notSubtitles) {
    test(`the subtitle rule does not keep ${name}`, () => {
      assertGone(story(`${markup}${BODY}`), "Zebra");
    });
  }

  test("words on both sides of a removed piece stay apart", () => {
    const line = "The animal went to the river and drank for an hour.";
    const article = story(`<div>${line}<div>Quokka</div>${line}</div>${BODY}`);
    assertGone(article, "Quokka");
    assert.ok(article.content.includes(`${line} ${line}`), article.content.slice(0, 150));
  });

  test("a body inside an aside is not lost", () => {
    const article = story(`${JUNK}<aside class="related">${BODY}</aside>`);
    assertGone(article, "Quokka");
    assertKept(article, BODY_TEXT.trim());
  });

  test("a body of inline tags, mostly links, is not lost", () => {
    const links = `<a href="/x">${BODY_TEXT}</a>`;
    const article = story(`<b>Quokka <i><span class="prose">${links}</span></i></b>`);
    assertGone(article, "Quokka");
    assertKept(article, BODY_TEXT.trim());
  });

  test("nothing inside the body is touched", () => {
    const inside = `<div class="prose"><p>${BODY_TEXT}</p><aside>Zebra one</aside><div class="related">Zebra two</div><ul><li><a href="/x">Zebra three</a></li></ul><button>Zebra four</button><h3>Zebra five</h3><div class="prose">Zebra six</div></div>`;
    const article = story(`${JUNK}${inside}`);
    assertGone(article, "Quokka");
    assert.equal(article.html.trim(), story(inside).html.trim());
    for (const word of ["one", "two", "three", "four", "five", "six"])
      assertKept(article, `Zebra ${word}`);
  });
});

describe("a page stays as it is", () => {
  const body = (length: number) => `<div class="prose">${letters(length)}</div>`;

  test("the body needs 75 % of the text", () => {
    assertKept(story(`${body(740)}${pieces(260)}`), "Quokka");
    assertGone(story(`${body(750)}${pieces(250)}`), "Quokka");
  });

  test("the body needs 200 characters", () => {
    assertKept(story(`${body(199)}${pieces(20)}`), "Quokka");
    assertGone(story(`${body(200)}${pieces(20)}`), "Quokka");
  });

  test("spaces and scripts do not count as text", () => {
    const wide = `<div class="prose">${letters(100)}${" \n".repeat(200)}${letters(90)}<script>${letters(900)}</script></div>`;
    assertKept(story(`${wide}${pieces(20)}`), "Quokka");
    assertGone(story(`${body(750)}<script>${letters(900)}</script>${pieces(250)}`), "Quokka");
  });

  test("two bodies, the first with 80 % of the text", () => {
    assertKept(story(`${body(800)}<div class="prose">${pieces(200)}</div>`), "Quokka");
  });

  test("an empty second body does not count", () => {
    assertGone(story(`${JUNK}${BODY}<div class="prose"> <script>x</script></div>`), "Quokka");
  });

  for (const attr of ['class="markdown-body"', 'class="proselike"', 'itemprop="description"']) {
    test(`${attr} does not name a body`, () => {
      assertKept(story(`${JUNK}<div ${attr}><p>${BODY_TEXT}</p></div>`), "Quokka");
    });
  }
});

describe("small pictures around the body go", () => {
  const picture = (attrs: string) => `<img src="/zebra.jpg" ${attrs}>`;
  const has = (inner: string) => {
    const article = story(`${JUNK}${inner}`);
    assertGone(article, "Quokka");
    return article.html.includes("/zebra.jpg");
  };

  for (const width of ["1", "36", "100", " 48 "]) {
    test(`width "${width}" goes`, () => {
      assert.equal(has(`${picture(`width="${width}"`)}${BODY}`), false, "before the body");
      assert.equal(has(`${BODY}<div><a>${picture(`width="${width}"`)}</a></div>`), false, "after");
    });
  }

  for (const attrs of ['width="101"', 'width="0"', 'width="50%"', 'width="48.5"', 'width=""', ""]) {
    test(`${attrs || "no width"} stays`, () => {
      assert.equal(has(`<div><span>${picture(attrs)}</span></div>${BODY}`), true);
    });
  }

  test("it goes from a figure and from a kept sentence, the words stay", () => {
    const small = picture('width="40"');
    const line = "The animal went to the river and drank for an hour.";
    const article = story(
      `<figure>${small}<figcaption>Zebra</figcaption></figure><p>${line}${small}</p>${BODY}`,
    );
    assert.ok(!article.html.includes("/zebra.jpg"), article.html.slice(0, 300));
    assertKept(article, "Zebra");
    assertKept(article, line);
  });

  test("a wide picture in a link stays, the word beside it goes", () => {
    assert.equal(has(`<a href="/x">${picture("")}Quokka</a>${BODY}`), true);
  });

  test("it goes from its <picture> too", () => {
    const wrapped = `<picture><source srcset="/z.webp">${picture('width="40"')}</picture>`;
    assert.equal(has(`${wrapped}${BODY}`), false);
  });

  test("a small picture inside the body stays", () => {
    const inside = `<div class="prose"><p>${BODY_TEXT}</p>${picture('width="40"')}</div>`;
    assert.equal(has(inside), true);
  });

  test("a small picture on a page that names no body stays", () => {
    const article = story(`<p>${BODY_TEXT}</p>${picture('width="40"')}`);
    assert.ok(article.html.includes("/zebra.jpg"), "the picture is lost");
  });
});

describe("hostile pages take linear time", () => {
  const long = (chars: number) => `<div class="prose">${"word ".repeat(chars / 5)}</div>`;

  test("45 000 bodies", () => {
    withinBound(`<body><article>${'<div class="prose">x</div>'.repeat(WIDE)}</article></body>`);
  });

  test("500 nested bodies", () => {
    const article = withinBound(
      `<body><article>${JUNK}${'<div class="prose">'.repeat(500)}${BODY_TEXT}</article></body>`,
    );
    assertGone(article, "Quokka");
  });

  test("45 000 short pieces around a body", () => {
    const half = "<i>a</i><button>b</button>".repeat(WIDE / 4);
    const article = withinBound(`<body><article>${half}${long(200_000)}${half}</article></body>`);
    assert.ok(!article.html.includes("<i>a</i>"), "a short piece is left");
  });

  test("45 000 small pictures and blocks around a body", () => {
    const pair = '<img src="/s.png" width="9"><p>a</p>';
    const article = withinBound(
      `<body><article>${pair.repeat(WIDE / 2)}${long(200_000)}</article></body>`,
    );
    assert.ok(!article.html.includes("<img"), "a small picture is left");
    assert.ok(!article.html.includes("<p>a</p>"), "a short piece is left");
  });

  test("a long link in 480 wrappers with a picture at each level", () => {
    const open = '<span><img src="/p.png">'.repeat(480);
    const deep = `${open}<a href="/x">${"a. ".repeat(150_000)}</a>${"</span>".repeat(480)}`;
    const article = withinBound(`<body><article>${deep}${long(1_400_000)}</article></body>`);
    assert.ok(!article.html.includes("a. a."), "the long link is left");
  });

  test("200 000 comments in one line", () => {
    const line = "The animal went to the river and drank for an hour.";
    const article = withinBound(
      `<body><article>${line}${"<!---->".repeat(200_000)}${BODY}${JUNK}</article></body>`,
    );
    assertKept(article, line);
    assertGone(article, "Quokka");
  });

  test("45 000 pieces at the bottom of 480 wrappers", () => {
    const deep = `${"<div>".repeat(480)}${"<p>a</p>".repeat(WIDE)}${"</div>".repeat(480)}`;
    const article = withinBound(`<body><article>${deep}${long(200_000)}</article></body>`);
    assert.ok(!article.html.includes("<p>a</p>"), "a short piece is left");
  });
});
