import { type Element, isTag, isText, type ParentNode } from "domhandler";
import { descendantElements } from "../../utils/html-limits.js";
import type { Fate } from "./articleFates.js";

/**
 * Whether `el` shows something once its descendants are known: an image with a `src`, or a
 * child that is non-whitespace text or shows something itself. Comments do not count, and
 * `trim()` treats a no-break space and U+FEFF as whitespace (a zero-width space is text).
 */
function showsSomething(el: Element, showing: ReadonlySet<Element>): boolean {
  if (el.name === "img") return el.attribs.src !== undefined;
  return el.children.some(
    (child) => (isText(child) && child.data.trim() !== "") || (isTag(child) && showing.has(child)),
  );
}

/**
 * The links (AFE-R94) and list items (ABE-R63) of a sanitized tree that have nothing to read or
 * see: no text and no image left, as a GitHub heading anchor whose only child was a dropped
 * `<svg>`. A `title` does not count, since the link is still an invisible Tab stop. A link is
 * unwrapped, not removed: a space or `<br>` inside it stays between the words. One pass in
 * reverse document order, so every element is checked after all its descendants. The tree is
 * not changed.
 */
export function emptyElementFates(root: ParentNode): Map<Element, Fate> {
  const showing = new Set<Element>();
  const fates = new Map<Element, Fate>();
  const elements = descendantElements(root);
  for (let index = elements.length - 1; index >= 0; index -= 1) {
    const el = elements[index];
    if (el === undefined) continue;
    if (showsSomething(el, showing)) showing.add(el);
    else if (el.name === "a") fates.set(el, "unwrap");
    else if (el.name === "li") fates.set(el, "drop");
  }
  return fates;
}
