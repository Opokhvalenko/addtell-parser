import { type Element, isTag, isText } from "domhandler";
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
 * Changes the fate of the links (AFE-R94) and list items (ABE-R63) that will have nothing to
 * read or see: no text and no image left, as a GitHub heading anchor whose only child is a
 * dropped `<svg>`. A `title` does not count, since the link is still an invisible Tab stop. A
 * link is unwrapped, not removed: a space or `<br>` inside it stays between the words.
 * `elements` are in document order and already cleaned; they are read in reverse, so every
 * element is checked after all its descendants.
 */
export function removeEmptyElements(elements: readonly Element[], fates: Map<Element, Fate>): void {
  const showing = new Set<Element>();
  for (let index = elements.length - 1; index >= 0; index -= 1) {
    const el = elements[index];
    if (el === undefined || fates.get(el) === "drop") continue;
    if (showsSomething(el, showing)) showing.add(el);
    else if (el.name === "a") fates.set(el, "unwrap");
    else if (el.name === "li") fates.set(el, "drop");
  }
}
