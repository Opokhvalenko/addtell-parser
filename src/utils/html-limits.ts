import {
  type AnyNode,
  type ChildNode,
  type Document,
  type Element,
  hasChildren,
  isTag,
  type ParentNode,
} from "domhandler";
import { parse } from "parse5";
import { adapter } from "parse5-htmlparser2-tree-adapter";

/**
 * Bounded parsing of untrusted HTML and tree walks that never recurse, so a hostile page can
 * neither exhaust memory nor overflow the stack nor make a walk quadratic. Article pages come
 * from links in the feed and ad markup from any signed-in user: anyone controls that HTML.
 */

/**
 * The deepest element a page may have, counted from `<html>` = 1 (`<body>` = 2). Chrome's
 * parser stops nesting at the same depth; real feed pages measured 23.12 reach 36.
 */
export const MAX_HTML_DEPTH = 512;

/**
 * The most elements one parse may create: 3× the largest real feed page measured 23.12
 * (16 631), ≈ 45 MB of tree. The HTML spec re-creates every open formatting element in each
 * new paragraph, so 26 KB of `<b id=…>` and `<p>` built 903 304 elements (ABE-R47): the byte
 * cap alone does not bound the tree.
 */
export const MAX_HTML_ELEMENTS = 50_000;

/**
 * The most attribute characters (names and values) one parse may create. A 2 MB page holds at
 * most about 2 M; more means the parser is copying an open `<a>`, `<b>`… with all its
 * attributes into every following paragraph, which the element cap does not see: 104 KB built
 * 76 MB of article HTML.
 */
export const MAX_HTML_ATTR_CHARS = 4_000_000;

/**
 * The most attributes one parse may create. Each costs memory whatever its length, so the same
 * copying with thousands of one-letter names passes the character cap: 24 KB ran a 460 MB heap
 * out of memory. A real 270 KB page measured 26.12 had 5 per element, about 87 000 on the
 * largest page; 200 000 took about 130 MB.
 */
export const MAX_HTML_ATTRS = 200_000;

export type HtmlLimit = "elements" | "depth" | "attributes" | "nodes";

export class HtmlLimitError extends Error {
  readonly limit: HtmlLimit;
  /** The cap that was passed. */
  readonly max: number;

  constructor(limit: HtmlLimit, max: number) {
    super(limit === "depth" ? "Page is nested too deeply" : "Page is too large");
    this.name = "HtmlLimitError";
    this.limit = limit;
    this.max = max;
  }
}

export type HtmlLimits = {
  readonly maxElements: number;
  readonly maxDepth: number;
  /** Attribute characters, names and values; `MAX_HTML_ATTR_CHARS` when not given. */
  readonly maxAttrChars?: number;
  /** Attributes; `MAX_HTML_ATTRS` when not given. */
  readonly maxAttrs?: number;
  /**
   * Nodes of every kind: elements, text, comments and the doctype. Not counted when not given.
   * The element cap does not see text and comments, and a sanitizer that unwraps a disallowed
   * tag pays for every child of it, whatever its kind.
   */
  readonly maxNodes?: number;
  /**
   * Parse as a browser with scripts on (default; cheerio's `load()`), where `<noscript>` holds
   * raw text, or with scripts off, where its content becomes elements. A check in front of
   * another parser must use that parser's setting, or the two count different trees: jsdom's
   * `DOMParser` (DOMPurify) parses with scripts off.
   */
  readonly scriptingEnabled?: boolean;
};

const DEFAULT_LIMITS: HtmlLimits = { maxElements: MAX_HTML_ELEMENTS, maxDepth: MAX_HTML_DEPTH };

/**
 * Parses a whole document exactly as cheerio's `load()` does (parse5 with cheerio's own tree
 * adapter, scripting on unless `limits.scriptingEnabled` is false), but stops with
 * `HtmlLimitError` once it has created more than `maxNodes` nodes (when given), `maxElements`
 * elements, `maxAttrs` attributes or `maxAttrChars` attribute characters, or when the result
 * nests deeper than `maxDepth`. Hand the result to `load()`.
 */
export function parseBoundedHtml(html: string, limits: HtmlLimits = DEFAULT_LIMITS): Document {
  let created = 0;
  let nodes = 0;
  let attrCount = 0;
  let attrChars = 0;
  const maxAttrs = limits.maxAttrs ?? MAX_HTML_ATTRS;
  const maxAttrChars = limits.maxAttrChars ?? MAX_HTML_ATTR_CHARS;
  const maxNodes = limits.maxNodes ?? Number.POSITIVE_INFINITY;
  const countAttrs = (attrs: Parameters<typeof adapter.adoptAttributes>[1]) => {
    attrCount += attrs.length;
    if (attrCount > maxAttrs) throw new HtmlLimitError("attributes", maxAttrs);
    for (const attr of attrs) attrChars += attr.name.length + attr.value.length;
    if (attrChars > maxAttrChars) throw new HtmlLimitError("attributes", maxAttrChars);
  };
  const countNode = () => {
    nodes += 1;
    if (nodes > maxNodes) throw new HtmlLimitError("nodes", maxNodes);
  };
  const counting: typeof adapter = {
    ...adapter,
    createElement(tagName, namespaceURI, attrs) {
      countNode();
      created += 1;
      if (created > limits.maxElements) throw new HtmlLimitError("elements", limits.maxElements);
      countAttrs(attrs);
      return adapter.createElement(tagName, namespaceURI, attrs);
    },
    // A repeated `<html …>` or `<body …>` tag creates no element: the parser moves its
    // attributes onto the existing one, and jsdom pays for each of them all the same
    adoptAttributes(recipient, attrs) {
      countAttrs(attrs);
      adapter.adoptAttributes(recipient, attrs);
    },
    createCommentNode(data) {
      countNode();
      return adapter.createCommentNode(data);
    },
    // Called once at most: a doctype anywhere but at the start is dropped
    setDocumentType(document, name, publicId, systemId) {
      countNode();
      adapter.setDocumentType(document, name, publicId, systemId);
    },
    // Text the parser adds next to text joins it: only a call that grows the child list made a node
    insertText(parent, text) {
      const before = parent.children.length;
      adapter.insertText(parent, text);
      if (parent.children.length > before) countNode();
    },
    // Text moved out of a table. Each call counts: jsdom puts it after the table, not before,
    // so the pieces mostly stay separate nodes there; where jsdom joins them, this counts more
    insertTextBefore(parent, text, reference) {
      countNode();
      adapter.insertTextBefore(parent, text, reference);
    },
  };
  const scriptingEnabled = limits.scriptingEnabled ?? true;
  const document = parse(html, { treeAdapter: counting, scriptingEnabled });
  if (exceedsHtmlDepth(document, limits.maxDepth))
    throw new HtmlLimitError("depth", limits.maxDepth);
  return document;
}

type Pending = { readonly node: AnyNode; readonly depth: number };

/**
 * True when an element sits deeper than `limit`. Only elements count; text and comments add
 * nothing. The walk also goes through non-element parents (the document, `<template>`
 * content), so nesting hidden there counts too. Stops at the first element over the limit.
 */
export function exceedsHtmlDepth(root: AnyNode, limit: number = MAX_HTML_DEPTH): boolean {
  const stack: Pending[] = [{ node: root, depth: 0 }];
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const depth = isTag(item.node) ? item.depth + 1 : item.depth;
    if (depth > limit) return true;
    if (!hasChildren(item.node)) continue;
    for (const child of item.node.children) stack.push({ node: child, depth });
  }
  return false;
}

/**
 * Every element below `root`, in document order, as cheerio's `.find("*")` on the document
 * returns them: `<template>` content included. (`.find()` from an element skips that content,
 * which let raw markup through the article sanitizer: ABE-R46.) Linear, where `.find()` on a
 * node with many children is quadratic.
 */
export function descendantElements(root: AnyNode): Element[] {
  const found: Element[] = [];
  if (!hasChildren(root)) return found;
  const stack: AnyNode[] = pushReversed([], root.children);
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (isTag(node)) found.push(node);
    if (hasChildren(node)) pushReversed(stack, node.children);
  }
  return found;
}

/**
 * The elements below `root` that pass `matches` and have no matching ancestor, in document
 * order; the walk does not enter a match. Same tree as `descendantElements`.
 */
export function topLevelElements(root: AnyNode, matches: (element: Element) => boolean): Element[] {
  const found: Element[] = [];
  if (!hasChildren(root)) return found;
  const stack: AnyNode[] = pushReversed([], root.children);
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (isTag(node) && matches(node)) {
      found.push(node);
      continue;
    }
    if (hasChildren(node)) pushReversed(stack, node.children);
  }
  return found;
}

/**
 * Makes `children` the child list of `parent` in one step, setting each child's `parent`,
 * `prev` and `next`. Linear, where moving nodes one at a time with cheerio is quadratic. The
 * caller detaches whatever it leaves out.
 */
export function setChildren(parent: ParentNode, children: ChildNode[]): void {
  children.forEach((child, index) => {
    child.parent = parent;
    child.prev = children[index - 1] ?? null;
    child.next = children[index + 1] ?? null;
  });
  parent.children = children;
}

/** Pushes `nodes` last-first, so popping the stack visits them in document order. */
export function pushReversed(stack: AnyNode[], nodes: readonly AnyNode[]): AnyNode[] {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index];
    if (node !== undefined) stack.push(node);
  }
  return stack;
}
