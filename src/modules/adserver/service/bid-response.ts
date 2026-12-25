import { escapeHtml } from "../../../utils/escape-html.js";
import { parseSizeKey } from "../utils/size.js";

/** The bid response of `GET /api/bid`: the slot size, the ad markup and the price of a line item. */

type SizedLineItem = {
  sizes?: string[];
  creative: { width?: number | null; height?: number | null };
};

/** The size to draw the ad at: the first listed size, else the creative's own, else "0x0". */
export function slotSizeKey(lineItem: SizedLineItem): string | undefined {
  if (Array.isArray(lineItem.sizes) && lineItem.sizes.length > 0) return lineItem.sizes[0];
  const { width, height } = lineItem.creative;
  if ((width ?? 0) > 0 && (height ?? 0) > 0) return `${width}x${height}`;
  return "0x0";
}

export function getCreativeSize(lineItem: SizedLineItem) {
  let w = 0;
  let h = 0;

  const sizeKey = slotSizeKey(lineItem);

  try {
    const parsed = parseSizeKey(sizeKey || "300x250");
    w = parsed.w;
    h = parsed.h;
  } catch {
    if ((lineItem.creative.width ?? 0) > 0 && (lineItem.creative.height ?? 0) > 0) {
      w = lineItem.creative.width as number;
      h = lineItem.creative.height as number;
    } else {
      w = 300;
      h = 250;
    }
  }

  return { w, h };
}

/**
 * The `adm` of a bid: an HTML creative as stored (sanitized on save), else an image tag. The
 * image URL is escaped for the attribute: today it is always `/api/creative-images/<uuid>`
 * (`isServableCreative`), so this guards a later source of URLs, not a live one.
 */
export function getAdMarkup(
  lineItem: { creative: { html?: string | null; url?: string | null } },
  w: number,
  h: number,
): string {
  if (lineItem.creative.html && lineItem.creative.html.length > 0) {
    return lineItem.creative.html;
  }
  if (lineItem.creative.url && lineItem.creative.url.length > 0) {
    return `<img src="${escapeHtml(lineItem.creative.url)}" width="${w}" height="${h}" alt="">`;
  }
  return "";
}

export function resolveCpm(lineItem: { minCpm?: number | null; maxCpm?: number | null }): number {
  if (typeof lineItem.maxCpm === "number") return lineItem.maxCpm;
  if (typeof lineItem.minCpm === "number") return lineItem.minCpm;
  return 0;
}
