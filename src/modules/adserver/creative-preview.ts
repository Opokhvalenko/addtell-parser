import { type Static, Type } from "@sinclair/typebox";

/**
 * What an owner's ad list shows for a creative. A leaf module (no service imports), so the
 * services and the schemas can both use it without an import cycle.
 */

/** Public path of a stored image; relative, so the site reaches it through its `/api/*` rewrite. */
export const CREATIVE_IMAGE_PATH = "/api/creative-images/";
export const HTML_MIME = "text/html";

/** Keys come from `randomUUID()`; the frontend accepts the same form only. */
const IMAGE_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Never the HTML body: an HTML creative only says that it is one. */
export const OwnLineItemPreview = Type.Union([
  Type.Object({ kind: Type.Literal("image"), url: Type.String() }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("html") }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("none") }, { additionalProperties: false }),
]);
export type CreativePreview = Static<typeof OwnLineItemPreview>;

/**
 * An image stored in the database is shown by its public URL; an HTML creative only says so
 * (the list does not read the body); legacy disk images, malformed URLs and missing creatives
 * show nothing. The URL wins over the MIME type, which is matched exactly as it is stored.
 */
export function previewOf(creative: { url: string; mime: string } | null): CreativePreview {
  if (!creative) return { kind: "none" };
  const { url, mime } = creative;
  if (
    url.startsWith(CREATIVE_IMAGE_PATH) &&
    IMAGE_KEY.test(url.slice(CREATIVE_IMAGE_PATH.length))
  ) {
    return { kind: "image", url };
  }
  if (mime === HTML_MIME) return { kind: "html" };
  return { kind: "none" };
}
