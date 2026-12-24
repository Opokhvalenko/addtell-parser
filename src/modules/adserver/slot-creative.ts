import { escapeHtml } from "../../utils/escape-html.js";
import { firstSize } from "./service/create.js";

/** `#rrggbb`: put into a style attribute as is. */
export type HexColor = `#${string}`;

/**
 * A text card filling one slot: headline, an optional tagline and a label (a button look for
 * the demo set, plain text for the house ads). Plain HTML, no links or images.
 */
export type SlotCreativeSpec = {
  /** `{w}x{h}`, the slot the card fills exactly. */
  size: string;
  background: HexColor;
  /** Drawn inside the slot (`box-sizing:border-box`), so it never grows it. */
  border?: HexColor;
  /** The base text colour, which the tagline takes. */
  text: HexColor;
  headline: string;
  headlineColor: HexColor;
  /**
   * Shown only when the slot is taller than the tagline threshold. A list is drawn as lines
   * joined by `<br>`, each escaped on its own, to break the text where it reads well.
   */
  tagline?: string | readonly [string, ...string[]];
  label: string;
  /** Inline style of the label span. */
  labelStyle: string;
};

/** Wide, short slots get one line; the rest stack headline, tagline and label. */
const ONE_LINE_MAX_HEIGHT = 90;
/** At or below this height there is room for the headline and the label only. */
const TAGLINE_MIN_HEIGHT = 45;
const HEADLINE_FONT_PX = { oneLine: 16, stacked: 20 } as const;
const TAGLINE_FONT_PX = 13;

/** The flex rules and headline size for a slot of this height. */
function layoutOf(height: number): { flex: string; headlinePx: number } {
  if (height <= ONE_LINE_MAX_HEIGHT) {
    return {
      flex: "flex-direction:row;justify-content:space-between;gap:12px;padding:0 16px",
      headlinePx: HEADLINE_FONT_PX.oneLine,
    };
  }
  return {
    flex: "flex-direction:column;justify-content:center;gap:10px;padding:16px",
    headlinePx: HEADLINE_FONT_PX.stacked,
  };
}

/** The tagline span, or nothing when there is none or the slot is too short for it. */
function taglineHtml(tagline: SlotCreativeSpec["tagline"], height: number): string {
  if (tagline === undefined || height <= TAGLINE_MIN_HEIGHT) return "";
  const lines = [tagline].flat().map(escapeHtml);
  return `<span style="font-size:${TAGLINE_FONT_PX}px">${lines.join("<br>")}</span>`;
}

export function slotCreativeHtml(spec: SlotCreativeSpec): string {
  const { w, h } = firstSize([spec.size]);
  const layout = layoutOf(h);
  const box = [
    `width:${w}px;height:${h}px;box-sizing:border-box;overflow:hidden`,
    `background:${spec.background}`,
  ];
  if (spec.border !== undefined) box.push(`border:1px solid ${spec.border}`);
  box.push(
    `color:${spec.text};font-family:Arial,sans-serif`,
    "display:flex;align-items:center;text-align:center",
    layout.flex,
  );
  return [
    `<div style="${box.join(";")}">`,
    `<strong style="color:${spec.headlineColor};font-size:${layout.headlinePx}px">${escapeHtml(spec.headline)}</strong>`,
    taglineHtml(spec.tagline, h),
    `<span style="${spec.labelStyle}">${escapeHtml(spec.label)}</span>`,
    "</div>",
  ].join("");
}
