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
import { pushReversed, setChildren } from "../../utils/html-limits.js";
import { standsApart } from "./articleBlocks.js";
import { isDropped } from "./articleFates.js";

/** The last character of a text is read from its last two code units, which hold a whole one. */
const LAST_CHAR_UNITS = 2;
/** `\p{M}`: a letter can be written as a letter and an accent. */
const ENDS_IN_WORD = /[\p{L}\p{M}\p{N}]$/u;
const STARTS_WITH_WORD = /^[\p{L}\p{N}]/u;

/** Reads a page node by node, in order, and finds the links that touch the link before them. */
class LinkReader {
  readonly touching = new Set<Element>();
  private readonly linkOf = new Map<AnyNode, Element>();
  /** The link whose last character is a letter or digit, while no text and no block follows it. */
  private ended: Element | undefined;

  /** Reads `node` and returns the children to read next. */
  read(node: AnyNode): readonly ChildNode[] {
    const outer = node.parent ? this.linkOf.get(node.parent) : undefined;
    if (isText(node)) this.text(node.data, outer);
    if (!hasChildren(node)) return [];
    const link = isTag(node) ? this.open(node, outer) : outer;
    if (link) this.linkOf.set(node, link);
    return isTag(node) && (isDropped(node) || node.name === "pre") ? [] : node.children;
  }

  private text(data: string, link: Element | undefined): void {
    if (link && this.ended && link !== this.ended && STARTS_WITH_WORD.test(data)) {
      this.touching.add(link);
    }
    this.ended = ENDS_IN_WORD.test(data.slice(-LAST_CHAR_UNITS)) ? link : undefined;
  }

  /** The link the content of `el` is in. A block or a line break parts two links. */
  private open(el: Element, outer: Element | undefined): Element | undefined {
    if (standsApart(el)) this.ended = undefined;
    return el.name === "a" ? el : outer;
  }
}

/** The links below `root` that touch the one before them; links in `<pre>` are not looked at. */
function touchingLinks(root: AnyNode): ReadonlySet<Element> {
  const reader = new LinkReader();
  const stack: AnyNode[] = [root];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    pushReversed(stack, reader.read(node));
  }
  return reader.touching;
}

/**
 * Puts a space between two links that touch, when a letter or digit stands on both sides:
 * the page keeps them apart with CSS. Other inline elements are left alone, since
 * they can divide a word, and so is `<pre>`.
 */
export function separateLinks(root: AnyNode): void {
  const touching = touchingLinks(root);
  const parents = new Set<ParentNode>();
  for (const link of touching) if (link.parent) parents.add(link.parent);
  for (const parent of parents) {
    setChildren(
      parent,
      parent.children.flatMap((child) =>
        isTag(child) && touching.has(child) ? [new Text(" "), child] : [child],
      ),
    );
  }
}
