import { type Static, Type } from "@sinclair/typebox";
import { ID_PARAM_MAX_LENGTH, OBJECT_ID_LENGTH } from "../../utils/object-id.js";
import { MAX_CREATIVE_HTML_LENGTH } from "./creative.js";
import { OwnLineItemPreview } from "./creative-preview.js";

/** "300x250": each side 1-99999 px; an upper case X is accepted and lowered later. */
export const SIZE_PATTERN = "^[1-9][0-9]{0,4}[xX][1-9][0-9]{0,4}$";
const MAX_SIZES = 10;
const MAX_GEO = 20;
const MAX_NAME_LENGTH = 200;
const MAX_FREQUENCY_PER_DAY = 1000;

/**
 * Body of a new line item. Built from the configured CPM ceiling, so one schema serves the JSON
 * route (Fastify validates it) and the multipart form (checked by hand against the same schema).
 */
export function lineItemBodySchema(maxCpm: number) {
  const cpm = Type.Number({ minimum: 0, maximum: maxCpm });
  return Type.Object(
    {
      // At least one visible character: a name of spaces would show as an empty row
      name: Type.String({ minLength: 1, maxLength: MAX_NAME_LENGTH, pattern: "\\S" }),
      sizes: Type.Array(Type.String({ pattern: SIZE_PATTERN }), {
        minItems: 1,
        maxItems: MAX_SIZES,
      }),
      adType: Type.Union([Type.Literal("banner"), Type.Literal("video"), Type.Literal("native")]),
      geo: Type.Array(Type.String({ minLength: 2, maxLength: 8 }), {
        default: [],
        maxItems: MAX_GEO,
      }),
      minCpm: Type.Optional(cpm),
      maxCpm: Type.Optional(cpm),
      frequencyPerDay: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_FREQUENCY_PER_DAY })),
      creativeId: Type.Optional(Type.String({ minLength: 1, maxLength: OBJECT_ID_LENGTH })),
      html: Type.Optional(Type.String({ maxLength: MAX_CREATIVE_HTML_LENGTH })),
    },
    { additionalProperties: false },
  );
}
export type LineItemBody = Static<ReturnType<typeof lineItemBodySchema>>;

export const LineItemParams = Type.Object(
  // Any short string: a malformed id gets the same 404 as another owner's id
  { id: Type.String({ minLength: 1, maxLength: ID_PARAM_MAX_LENGTH }) },
  { additionalProperties: false },
);
export type LineItemParams = Static<typeof LineItemParams>;

export const LineItemPatchBody = Type.Object(
  { active: Type.Boolean() },
  { additionalProperties: false },
);
export type LineItemPatchBody = Static<typeof LineItemPatchBody>;

/** A line item as its owner sees it. */
export const OwnLineItem = Type.Object({
  id: Type.String(),
  name: Type.String(),
  sizes: Type.Array(Type.String()),
  adType: Type.String(),
  geo: Type.Array(Type.String()),
  minCpm: Type.Union([Type.Number(), Type.Null()]),
  maxCpm: Type.Union([Type.Number(), Type.Null()]),
  frequencyPerDay: Type.Union([Type.Integer(), Type.Null()]),
  active: Type.Boolean(),
  creativeId: Type.String(),
  createdAt: Type.String({ format: "date-time" }),
  preview: OwnLineItemPreview,
});
export const OwnLineItemList = Type.Object({ items: Type.Array(OwnLineItem) });
