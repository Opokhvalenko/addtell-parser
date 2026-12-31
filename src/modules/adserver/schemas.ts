import { type Static, Type } from "@sinclair/typebox";
import { ID_PARAM_MAX_LENGTH, OBJECT_ID_LENGTH } from "../../utils/object-id.js";
import { MAX_CREATIVE_HTML_LENGTH } from "./creative.js";
import { OwnLineItemPreview } from "./creative-preview.js";

/** "300x250": each side 1-99999 px; an upper case X is accepted and lowered later. */
export const SIZE_PATTERN = "^[1-9][0-9]{0,4}[xX][1-9][0-9]{0,4}$";
/** A country: exactly two letters (ISO 3166 alpha-2 shape); lower case is upper-cased later. */
export const GEO_CODE_PATTERN = "^[A-Za-z]{2}$";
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
      geo: Type.Array(Type.String({ pattern: GEO_CODE_PATTERN }), {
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

/** One answer for a malformed id, an unknown id and another owner's id. */
export const LINE_ITEM_NOT_FOUND = "Line item not found";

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

/** The winning bid for a slot; the route always sends every field. */
export const BidResponse = Type.Object(
  {
    lineItemId: Type.String(),
    cpm: Type.Number(),
    w: Type.Integer(),
    h: Type.Integer(),
    adm: Type.String({ description: "The ad markup; empty for an image-only creative" }),
    adomain: Type.Array(Type.String()),
    ttl: Type.Integer(),
    cur: Type.String(),
  },
  { description: "The winning line item" },
);

/** An own HTML ad, as its owner looks at it. */
export const AdPreview = Type.Object(
  { html: Type.String(), w: Type.Integer(), h: Type.Integer() },
  { description: "The markup and size a bid of this ad has" },
);

/** The id of a created line item. */
export const CreatedLineItem = Type.Object({ id: Type.String() }, { description: "Created" });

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
export const OwnLineItemList = Type.Object({
  items: Type.Array(OwnLineItem),
  limit: Type.Integer({
    description: "Ads per account when each has its own creative: the lower of the two caps",
  }),
});
