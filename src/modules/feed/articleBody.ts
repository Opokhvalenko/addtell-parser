import {
  type AnyNode,
  type ChildNode,
  type Element,
  hasChildren,
  isTag,
  isText,
  type ParentNode,
  Text,
} from "domhandler";
import {
  descendantElements,
  pushReversed,
  setChildren,
  topLevelElements,
} from "../../utils/html-limits.js";
import { LINE_TAGS } from "./articleBlocks.js";
import { isDropped } from "./articleFates.js";

/**
 * Many sites name the element with the text of a story. When a page does, the share buttons,
 * author, related lists and adverts around it go, with no rule for each site. What may belong to
 * the story stays: the headline, subtitles, pictures, tables, code and whole sentences.
 */

/** `markdown-body` is left out: on GitHub a part of the page can stand beside it. */
const BODY_CLASSES = new Set([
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
]);
/** A smaller element may be a teaser or a part of the story. */
const MIN_BODY_CHARS = 200;
const MIN_BODY_SHARE = 0.75;

/** Text this long is a sentence with any ending, a shorter one needs a full stop. */
const LONG_TEXT_CHARS = 100;
const MIN_SENTENCE_CHARS = 40;
const SENTENCE_END = /[.!?…]["'”’»)]?$/;
/** Text with this share of it in links, or more, is a list of links. */
const MAX_LINK_SHARE = 0.5;

/** A picture up to this wide is an icon or the author's face. */
const MAX_SMALL_WIDTH = 100;

const KEPT_TAGS = new Set(["h1", "figure", "pre", "table", "blockquote"]);
const LIST_TAGS = new Set(["ul", "ol", "dl"]);

/** What was read before a place in the page; two of these tell what stands between them. */
type Mark = {
  readonly chars: number;
  readonly linkChars: number;
  readonly lines: number;
  readonly buttons: number;
  readonly images: number;
};
const START: Mark = { chars: 0, linkChars: 0, lines: 0, buttons: 0, images: 0 };

/** The text of a container as one line, and where each node of it starts and ends. */
class PageText {
  private readonly text: string;
  private readonly parts: string[] = [];
  private readonly spans = new Map<AnyNode, { from: Mark; to: Mark }>();
  private mark = START;
  private afterSpace = true;
  private linkDepth = 0;

  /** One pass for all nodes, however deep they stand. Code and styles are skipped. */
  constructor(container: ParentNode) {
    const stack: AnyNode[] = [container];
    for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
      const span = this.spans.get(node);
      if (span !== undefined) {
        // The second visit, after everything inside
        span.to = this.mark;
        if (isLink(node)) this.linkDepth -= 1;
      } else if (isText(node)) {
        this.read(node);
      } else if (isTag(node) && !isDropped(node)) {
        this.enter(node);
        stack.push(node);
        pushReversed(stack, node.children);
      }
    }
    this.text = this.parts.join("");
  }

  private read(node: Text): void {
    const from = this.mark;
    const line = node.data.replace(/\s+/g, " ");
    const added = this.afterSpace ? line.trimStart() : line;
    if (added !== "") this.afterSpace = added.endsWith(" ");
    this.parts.push(added);
    const chars = from.chars + added.length;
    const linkChars = from.linkChars + (this.linkDepth > 0 ? added.length : 0);
    this.mark = { ...from, chars, linkChars };
    this.spans.set(node, { from, to: this.mark });
  }

  private enter(el: Element): void {
    this.spans.set(el, { from: this.mark, to: this.mark });
    if (isLink(el)) this.linkDepth += 1;
    this.mark = counted(el, this.mark);
  }

  /** How many `what` the node is and holds. */
  count(node: AnyNode, what: keyof Mark): number {
    const span = this.spans.get(node);
    return span === undefined ? 0 : span.to[what] - span.from[what];
  }

  /** The text of `nodes`, which stand next to each other. */
  textOf(nodes: readonly AnyNode[]): string {
    const spans = nodes.flatMap((node) => this.spans.get(node) ?? []);
    return this.text.slice(spans[0]?.from.chars, spans.at(-1)?.to.chars ?? 0).trim();
  }

  isBefore(node: AnyNode, other: AnyNode): boolean {
    return (this.spans.get(node)?.from.chars ?? 0) <= (this.spans.get(other)?.from.chars ?? 0);
  }
}

function isLink(node: AnyNode): boolean {
  return isTag(node) && node.name === "a";
}

function counted(el: Element, mark: Mark): Mark {
  if (el.name === "img") return { ...mark, images: mark.images + 1 };
  if (el.name === "button") return { ...mark, buttons: mark.buttons + 1 };
  return LINE_TAGS.has(el.name) ? { ...mark, lines: mark.lines + 1 } : mark;
}

function namesBody(el: Element): boolean {
  if (el.attribs.itemprop?.split(/\s+/).includes("articleBody")) return true;
  return el.attribs.class?.split(/\s+/).some((name) => BODY_CLASSES.has(name)) ?? false;
}

/** The one element that holds the text of the story, when the page names it. */
function findBody(container: Element, page: PageText): Element | undefined {
  const named = topLevelElements(container, namesBody).filter((el) => page.textOf([el]) !== "");
  const body = named.length === 1 ? named[0] : undefined;
  if (body === undefined) return undefined;
  const { length } = page.textOf([body]);
  const enough =
    length >= MIN_BODY_CHARS && length >= page.textOf([container]).length * MIN_BODY_SHARE;
  return enough ? body : undefined;
}

function isSmallPicture(el: Element): boolean {
  if (el.name !== "img" || !/^\s*\d+\s*$/.test(el.attribs.width ?? "")) return false;
  const width = Number(el.attribs.width);
  return width >= 1 && width <= MAX_SMALL_WIDTH;
}

/** Takes the icons and faces outside `body` out. */
function removeSmallPictures(container: Element, body: Element): void {
  const inBody = new Set<AnyNode>(descendantElements(body));
  const parents = new Set<ParentNode>();
  const goes = (node: AnyNode) => isTag(node) && isSmallPicture(node) && !inBody.has(node);
  for (const el of descendantElements(container)) if (goes(el) && el.parent) parents.add(el.parent);
  for (const parent of parents) {
    setChildren(
      parent,
      parent.children.filter((child) => !goes(child)),
    );
  }
}

/** What happens to a block around the body: it stays, goes, or stays with its own children judged. */
type Verdict = "keep" | "drop" | "open";

class Narrowing {
  private readonly toOpen: ParentNode[] = [];
  /** The elements the body stands in. */
  private readonly outer = new Set<AnyNode>();

  constructor(
    private readonly page: PageText,
    private readonly body: Element,
  ) {}

  /** Rebuilds the child list of every opened element once. */
  run(container: Element): void {
    for (let at = this.body.parent; at !== null && at !== container; at = at.parent) {
      this.outer.add(at);
    }
    this.toOpen.push(container);
    for (let el = this.toOpen.pop(); el !== undefined; el = this.toOpen.pop()) {
      setChildren(el, this.judged(el.children));
    }
  }

  private judged(children: readonly ChildNode[]): ChildNode[] {
    const kept: ChildNode[] = [];
    let inline: ChildNode[] = [];
    // One at a time: a page can hold more nodes than a call takes arguments
    const settleInline = () => {
      for (const node of this.inlineKept(inline)) kept.push(node);
      inline = [];
    };
    for (const child of children) {
      if (this.isInline(child)) {
        inline.push(child);
        continue;
      }
      settleInline();
      const verdict = this.verdict(child);
      // The words on both sides of a removed block stay apart
      kept.push(verdict === "drop" ? new Text(" ") : child);
      if (verdict === "open" && hasChildren(child)) this.toOpen.push(child);
    }
    settleInline();
    return kept;
  }

  /** Text and tags within a line; neighbours are judged together, so no word leaves a sentence. */
  private isInline(node: ChildNode): boolean {
    if (!isTag(node)) return true;
    if (node === this.body || this.outer.has(node)) return false;
    if (isAside(node) || (node.name === "button" && !isInSentence(node))) return false;
    return this.page.count(node, "lines") === 0;
  }

  private inlineKept(nodes: ChildNode[]): ChildNode[] {
    if (nodes.length === 0 || this.isSentence(nodes)) return nodes;
    return nodes.filter((node) => {
      if (!isTag(node) || this.page.count(node, "images") === 0) return false;
      this.toOpen.push(node);
      return true;
    });
  }

  private verdict(node: ChildNode): Verdict {
    if (node === this.body) return "keep";
    if (this.outer.has(node)) return "open";
    if (!isTag(node) || isAside(node)) return "drop";
    if (KEPT_TAGS.has(node.name)) return "keep";
    if (this.page.isBefore(node, this.body) && this.isSubtitle(node)) return "keep";
    if (LIST_TAGS.has(node.name)) return this.isStoryList(node) ? "keep" : "drop";
    const own = LINE_TAGS.has(node.name) ? 1 : 0;
    if (this.page.count(node, "lines") > own) return "open";
    if (this.isSentence([node])) return "keep";
    return this.page.count(node, "images") > 0 ? "open" : "drop";
  }

  private isSubtitle(el: Element): boolean {
    if (/^h[2-6]$/.test(el.name)) return true;
    const named = el.name === "p" && /(^|\s)subtitle(\s|$)/.test(el.attribs.class ?? "");
    return named && this.hasFewLinks([el]);
  }

  private isStoryList(list: Element): boolean {
    if (this.page.textOf([list]) === "") return this.page.count(list, "images") > 0;
    return this.page.count(list, "buttons") === 0 && this.hasFewLinks([list]);
  }

  private isSentence(nodes: readonly ChildNode[]): boolean {
    const text = this.page.textOf(nodes);
    const long = text.length >= LONG_TEXT_CHARS;
    const ended = text.length >= MIN_SENTENCE_CHARS && SENTENCE_END.test(text.slice(-2));
    return (long || ended) && this.hasFewLinks(nodes);
  }

  private hasFewLinks(nodes: readonly ChildNode[]): boolean {
    let linkChars = 0;
    for (const node of nodes) linkChars += this.page.count(node, "linkChars");
    return linkChars < this.page.textOf(nodes).length * MAX_LINK_SHARE;
  }
}

/** Whether words stand right before and right after `el`, as around a key name in a sentence. */
function isInSentence(el: Element): boolean {
  return [el.prev, el.next].every((node) => node && isText(node) && /\p{L}/u.test(node.data));
}

function isAside(el: Element): boolean {
  return el.name === "aside" || /(^|\s)related(\s|$)/i.test(el.attribs.class ?? "");
}

/**
 * Leaves only the story in `container` when the page names the story's body and it holds most of
 * the text; otherwise changes nothing. The body itself is not touched.
 */
export function keepStoryBody(container: Element): void {
  const page = new PageText(container);
  const body = findBody(container, page);
  if (body === undefined) return;
  removeSmallPictures(container, body);
  new Narrowing(page, body).run(container);
}
