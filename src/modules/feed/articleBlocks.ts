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
import { type Fate, isDropped } from "./articleFates.js";

/**
 * The block layout a story keeps once its page's own tags and CSS are gone (ABE-R63): which
 * tables hold data, which `<div>` is a paragraph, and a break wherever a block starts or ends,
 * so that no two words are glued together. Every pass is linear and none recurses.
 */

/**
 * Elements that stand apart from the text around them; `<br>` is handled apart, since it is a
 * break itself. A `<button>` stays on the line, but it is a box: its words touch no others.
 */
const BLOCK_TAGS = new Set(
  (
    "address article aside blockquote button caption center dd details dialog dir div dl dt fieldset " +
    "figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr legend li main menu nav " +
    "ol p pre search section summary table tbody td tfoot th thead tr ul"
  ).split(" "),
);
/** The blocks that take a line of their own: a `<div>` with one is not a paragraph, code breaks at one. */
export const LINE_TAGS = new Set([...BLOCK_TAGS].filter((tag) => tag !== "button"));
const TABLE_PARTS = new Set(["table", "caption", "thead", "tbody", "tfoot", "tr", "th", "td"]);
const CELL_TAGS = new Set(["th", "td"]);
const LAYOUT_ROLES = new Set(["presentation", "none"]);
/** A paragraph inside one of these is not allowed, or adds a gap the page does not have. */
const NO_PARAGRAPH_INSIDE = new Set(
  "p h1 h2 h3 h4 h5 h6 li td th caption pre a figcaption".split(" "),
);

type Table = { layout: boolean; hasRowOfCells: boolean };

function newTable(el: Element): Table {
  const role = el.attribs.role?.trim().toLowerCase() ?? "";
  return { layout: LAYOUT_ROLES.has(role), hasRowOfCells: false };
}

/** The table each element is in (a table is in itself), in one walk of `elements`. */
function tablesOf(elements: readonly Element[]): Map<AnyNode, Table> {
  const tableOf = new Map<AnyNode, Table>();
  const rowsWithCell = new Set<AnyNode>();
  for (const el of elements) {
    const outer = el.parent ? tableOf.get(el.parent) : undefined;
    const table = el.name === "table" ? newTable(el) : outer;
    if (!table) continue;
    tableOf.set(el, table);
    if (outer && table !== outer) outer.layout = true;
    if (!CELL_TAGS.has(el.name) || !el.parent) continue;
    if (rowsWithCell.has(el.parent)) table.hasRowOfCells = true;
    rowsWithCell.add(el.parent);
  }
  return tableOf;
}

/**
 * The parts of the tables that only place things on the page: marked so by their role, with a
 * table inside, or with no row of two cells. A part outside any table counts too.
 */
function layoutParts(elements: readonly Element[]): Set<Element> {
  const tableOf = tablesOf(elements);
  const parts = new Set<Element>();
  for (const el of elements) {
    if (!TABLE_PARTS.has(el.name)) continue;
    const table = tableOf.get(el);
    if (!table || table.layout || !table.hasRowOfCells) parts.add(el);
  }
  return parts;
}

function hasOwnText(el: Element): boolean {
  return el.children.some((child) => isText(child) && child.data.trim() !== "");
}

/** The `<div>` elements that hold readable text and no block but buttons, from the innermost out. */
function textOnlyDivs(elements: readonly Element[]): Set<Element> {
  const withText = new Set<AnyNode>();
  const withBlock = new Set<AnyNode>();
  const divs = new Set<Element>();
  for (let index = elements.length - 1; index >= 0; index -= 1) {
    const el = elements[index];
    if (el === undefined || isDropped(el)) continue;
    const text = withText.has(el) || hasOwnText(el);
    const holdsBlock = withBlock.has(el);
    if (el.name === "div" && text && !holdsBlock) divs.add(el);
    if (el.parent && text) withText.add(el.parent);
    if (el.parent && (holdsBlock || LINE_TAGS.has(el.name))) withBlock.add(el.parent);
  }
  return divs;
}

/**
 * Renames each text-only `<div>` to `<p>`, except where a paragraph does not belong, and
 * returns the parts of layout tables, which the caller unwraps. `elements` are all the elements
 * of the tree in document order.
 */
export function prepareBlocks(elements: readonly Element[]): Set<Element> {
  const layout = layoutParts(elements);
  const divs = textOnlyDivs(elements);
  const noParagraph = new Set<AnyNode>();
  for (const el of elements) {
    const inside = el.parent !== null && noParagraph.has(el.parent);
    if (inside || (NO_PARAGRAPH_INSIDE.has(el.name) && !layout.has(el))) noParagraph.add(el);
    if (!inside && divs.has(el)) el.name = "p";
  }
  return layout;
}

type Break = { readonly node: Text; readonly list: ChildNode[]; readonly inCode: boolean };

/**
 * Puts the breaks into the lists being built. A break asked for at a block edge waits as an
 * empty text node until something readable follows, and is filled only if no whitespace of the
 * page stands between: a space, or a newline in code, where indentation alone is not a new line.
 */
class Breaks {
  private waiting: Break | undefined;
  // What stands since the last readable text; the start of the story needs no break
  private space = true;
  private newline = true;

  request(list: ChildNode[], inCode: boolean): void {
    if (this.waiting) return;
    this.waiting = { node: new Text(""), list, inCode };
    list.push(this.waiting.node);
  }

  /** `inner` is finished and its element stands in `outer`: a break at its end moves out. */
  leave(inner: ChildNode[], outer: ChildNode[], inCode: boolean): void {
    if (inner === outer || this.waiting?.list !== inner) return;
    this.waiting = undefined;
    this.request(outer, inCode);
  }

  text(data: string): void {
    const rest = data.trimStart();
    this.see(data.slice(0, data.length - rest.length));
    if (rest === "") return;
    this.readable();
    this.see(rest.slice(rest.trimEnd().length));
  }

  /** Something to read follows: the waiting break is filled if it is needed. */
  private readable(): void {
    if (this.waiting) {
      const { node, inCode } = this.waiting;
      if (inCode && !this.newline) node.data = "\n";
      if (!inCode && !this.space) node.data = " ";
    }
    this.waiting = undefined;
    this.space = false;
    this.newline = false;
  }

  private see(whitespace: string): void {
    if (whitespace !== "") this.space = true;
    if (whitespace.includes("\n")) this.newline = true;
  }
}

type Frame = {
  readonly children: readonly ChildNode[];
  /** The next child to visit. */
  next: number;
  /** The nearest kept element, whose children `list` becomes. */
  readonly parent: ParentNode;
  readonly list: ChildNode[];
  readonly inCode: boolean;
  /** Set for a frame of an unwrapped element: it shares `list` with the frame below. */
  readonly unwrapped: boolean;
  readonly block: boolean;
};

/** Whether a break stands at the edges of `el`: a button in code stays a part of its line. */
function breaksAt(el: Element, inCode: boolean): boolean {
  return (inCode ? LINE_TAGS : BLOCK_TAGS).has(el.name);
}

/** An unwrapped element's frame continues its parent's list, a kept one's starts its own. */
function frameOf(el: Element, at: Frame, unwrapped: boolean): Frame {
  return {
    children: el.children,
    next: 0,
    parent: unwrapped ? at.parent : el,
    list: unwrapped ? at.list : [],
    inCode: at.inCode || (!unwrapped && el.name === "pre"),
    unwrapped,
    block: breaksAt(el, at.inCode),
  };
}

/** Closes `done`, a finished element, inside `outer`; the root has no `outer`. */
function closeFrame(done: Frame, outer: Frame | undefined, breaks: Breaks): void {
  if (outer) breaks.leave(done.list, outer.list, outer.inCode);
  if (!done.unwrapped) setChildren(done.parent, done.list);
  if (outer && done.block) breaks.request(outer.list, outer.inCode);
}

/** Puts `el` where its fate says and returns the frame of its children, if it stays at all. */
function openElement(el: Element, at: Frame, fate: Fate, breaks: Breaks): Frame | undefined {
  if (breaksAt(el, at.inCode)) breaks.request(at.list, at.inCode);
  if (fate === "drop") return undefined;
  if (el.name === "br") breaks.text("\n");
  if (fate === "keep") at.list.push(el);
  return frameOf(el, at, fate === "unwrap");
}

/**
 * Rebuilds the tree below `container` from the fates, in one walk: dropped elements left out,
 * unwrapped ones replaced by their children, and a break at every block edge where the page has
 * no whitespace.
 */
export function rebuildWithBreaks(container: ParentNode, fates: ReadonlyMap<Element, Fate>): void {
  const breaks = new Breaks();
  const root: Frame = {
    children: container.children,
    next: 0,
    parent: container,
    list: [],
    inCode: false,
    unwrapped: false,
    block: false,
  };
  const stack = [root];
  for (let at = stack.at(-1); at !== undefined; at = stack.at(-1)) {
    const node = at.children[at.next];
    at.next += 1;
    if (node === undefined) {
      stack.pop();
      closeFrame(at, stack.at(-1), breaks);
    } else if (isTag(node)) {
      const frame = openElement(node, at, fates.get(node) ?? "keep", breaks);
      if (frame) stack.push(frame);
    } else {
      if (isText(node)) breaks.text(node.data);
      at.list.push(node);
    }
  }
}

/** Whether the text before `node` and the text after it stand apart. */
export function standsApart(node: AnyNode): boolean {
  return isTag(node) && (node.name === "br" || BLOCK_TAGS.has(node.name));
}

/** The text below `root` on one line, with a space at every block edge and for every `<br>`. */
export function textWithBreaks(root: AnyNode): string {
  let text = "";
  const stack: AnyNode[] = [root];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (isText(node)) text += node.data;
    if (!hasChildren(node)) continue;
    if (standsApart(node)) {
      text += " ";
      stack.push(new Text(" "));
    }
    pushReversed(stack, node.children);
  }
  return text.replace(/\s+/g, " ").trim();
}
