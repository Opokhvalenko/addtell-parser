import { type HexColor, slotCreativeHtml } from "./slot-creative.js";

/**
 * The operator's house ads (DES14-8), published by `npm run seed:demo-ads`: they fill every slot
 * that no pricier (or equally priced newer) line item of our ad server takes, such as the demo set
 * in a demo session. The site always picks our ad server's bid, so a house ad wins over Prebid too. The ad frame is always
 * `color-scheme: light` and the sanitiser drops `<style>`, so a creative cannot follow the site
 * theme: one quiet palette fits both themes (contrast 1.14 against the dark page, an ordinary
 * dark ad on the light one).
 */
export const HOUSE_AD_PALETTE = {
  background: "#1c1a2e",
  border: "#3a3566",
  headline: "#ffffff",
  tagline: "#c9cbd6",
  label: "#b4a5ff",
} as const satisfies Record<string, HexColor>;

/** Every house ad bids this; the demo account's own ads bid more, so they win a demo session. */
export const HOUSE_AD_CPM = 1;

/** Plain text only: `escapeHtml` writes `'` as `&#39;`, which the sanitiser would rewrite. */
export const HOUSE_AD_COPY = {
  headline: "AdTell",
  sidebar: ["This is our own ad.", "AdTell is a demo of online ads"],
  wide: "This is our own ad, nobody paid for it",
  /** Two lines: as one it does not fit beside the headline and the label. */
  phone: ["This is our own ad,", "nobody paid for it"],
  label: "House ad",
} as const;

type Tagline = keyof Pick<typeof HOUSE_AD_COPY, "sidebar" | "wide" | "phone">;

/** One house ad per slot size; the site requests all but 300x600 today, which is kept ready. */
export const HOUSE_AD_SIZES = ["300x250", "300x600", "728x90", "970x90", "320x50"] as const;
export type HouseAdSize = (typeof HOUSE_AD_SIZES)[number];

/** The wide banners and the 300x250 sidebar are on screen together, so they say different things. */
const TAGLINE_BY_SIZE: Readonly<Record<HouseAdSize, Tagline>> = {
  "300x250": "sidebar",
  "300x600": "sidebar",
  "728x90": "wide",
  "970x90": "wide",
  "320x50": "phone",
};

/**
 * Plain coloured text, no frame, padding or fill: framed it looked like a button, and it is not
 * a link and asks nothing of the visitor. Smaller than the 13px tagline, so it reads as a label.
 */
const LABEL_STYLE = `color:${HOUSE_AD_PALETTE.label};white-space:nowrap;font-size:12px`;

export function houseAdHtml(size: HouseAdSize): string {
  return slotCreativeHtml({
    size,
    background: HOUSE_AD_PALETTE.background,
    border: HOUSE_AD_PALETTE.border,
    text: HOUSE_AD_PALETTE.tagline,
    headline: HOUSE_AD_COPY.headline,
    headlineColor: HOUSE_AD_PALETTE.headline,
    tagline: HOUSE_AD_COPY[TAGLINE_BY_SIZE[size]],
    label: HOUSE_AD_COPY.label,
    labelStyle: LABEL_STYLE,
  });
}
