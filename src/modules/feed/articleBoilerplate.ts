import { type AnyNode, type ChildNode, type Element, hasChildren, isTag, isText } from "domhandler";
import { descendantElements } from "../../utils/html-limits.js";
import { isDropped } from "./articleFates.js";

/**
 * What a page puts around a story and a reader does not need: navigation, breadcrumbs,
 * «Edit this page» and «reply» links, and the source of a diagram.
 */

/** A breadcrumb is short; a wrapper named `has-breadcrumbs` holds the story. */
const MAX_BREADCRUMB_CHARS = 300;
/**
 * How far one element is read, indentation included. A page of nested breadcrumbs costs a fixed
 * amount per element, however much they hold.
 */
const MAX_READ_CHARS = 2000;
const MAX_READ_NODES = 200;

/** The whole text of a link or button, compared in lower case with single spaces. */
const EDIT_PHRASES = new Set([
  "edit this page",
  "edit page",
  "edit on github",
  "edit this page on github",
  "on this page",
]);

/**
 * An element that is or holds one of these is never boilerplate: an unclosed `<nav>` takes in
 * the rest of the page, and `<body class="has-breadcrumbs">` is the page.
 */
const STORY_TAGS = new Set(["article", "main", "h1", "body"]);

/** The node after `node` in document order below `root`; content of dropped elements is skipped. */
function nextNode(node: AnyNode, root: Element): ChildNode | null {
  const entered = hasChildren(node) && !(isTag(node) && isDropped(node));
  const child = entered ? node.children[0] : undefined;
  if (child !== undefined) return child;
  for (let at: AnyNode | null = node; at !== null && at !== root; at = at.parent) {
    if (at.next !== null) return at.next;
  }
  return null;
}

/** The text of `el` with single spaces, or undefined when there is too much to read. */
function shortText(el: Element): string | undefined {
  let text = "";
  let nodes = 0;
  for (let node = nextNode(el, el); node !== null; node = nextNode(node, el)) {
    nodes += 1;
    if (isText(node)) text += node.data;
    if (nodes > MAX_READ_NODES || text.length > MAX_READ_CHARS) return undefined;
  }
  return text.replace(/\s+/g, " ").trim();
}

function isNavigation(el: Element): boolean {
  return el.name === "nav" || el.attribs.role?.trim().toLowerCase() === "navigation";
}

function isBreadcrumb(el: Element): boolean {
  const named =
    /breadcrumb/i.test(el.attribs.class ?? "") ||
    /breadcrumb/i.test(el.attribs["aria-label"] ?? "");
  const text = named ? shortText(el) : undefined;
  return text !== undefined && text.length <= MAX_BREADCRUMB_CHARS;
}

/**
 * Whether `el` is a heading's own link or has words right before or after it: taken out, it
 * would leave an empty heading or a broken sentence.
 */
function belongsToText(el: Element): boolean {
  if (el.parent && isTag(el.parent) && /^h[1-6]$/.test(el.parent.name)) return true;
  // Only the text next to it: links nested in each other all look at the same neighbours
  const before = el.prev && isText(el.prev) ? el.prev.data.slice(-MAX_READ_CHARS) : "";
  const after = el.next && isText(el.next) ? el.next.data.slice(0, MAX_READ_CHARS) : "";
  return /\p{L}/u.test(before) || /\p{L}/u.test(after);
}

function isEditLink(el: Element): boolean {
  if ((el.name !== "a" && el.name !== "button") || belongsToText(el)) return false;
  const text = shortText(el);
  return text !== undefined && EDIT_PHRASES.has(text.toLowerCase());
}

/**
 * The block GitHub draws a diagram in: its source, and a «Loading» for screen readers. A sample
 * in ordinary code has no such mark and stays.
 */
function isDiagramSource(el: Element): boolean {
  return el.attribs["data-type"] === "mermaid";
}

/** The outermost element that holds `el` and nothing else, such as the `<u>` around a link. */
function outermostWrapper(el: Element): Element {
  let at = el;
  while (at.parent && isTag(at.parent) && at.parent.children.length === 1) at = at.parent;
  return at;
}

/** The «reply» link under a Hacker News comment. */
function isReplyLink(el: Element): boolean {
  if (!el.attribs.href?.startsWith("reply?") || shortText(el) !== "reply") return false;
  return !belongsToText(outermostWrapper(el));
}

/** The story elements below `root` and everything around them. Each element is marked once. */
function storyElements(root: AnyNode): Set<AnyNode> {
  const found = new Set<AnyNode>();
  for (const el of descendantElements(root)) {
    if (!STORY_TAGS.has(el.name)) continue;
    for (let at: AnyNode | null = el; at !== null && !found.has(at); at = at.parent) found.add(at);
  }
  return found;
}

/** A test for the elements of the page `root` that leave it with their content. */
export function boilerplateIn(root: AnyNode): (el: Element) => boolean {
  const story = storyElements(root);
  const tests = [isNavigation, isBreadcrumb, isEditLink, isDiagramSource, isReplyLink];
  return (el) => !story.has(el) && tests.some((matches) => matches(el));
}
