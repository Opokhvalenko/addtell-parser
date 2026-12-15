import { type Static, Type } from "@sinclair/typebox";
import { ID_PARAM_MAX_LENGTH } from "../../utils/object-id.js";
import { GROUP_KEYS, METRIC_KEYS } from "../analytics/store.js";

/** A loose guard only: the name rules (trim, NFC, 1–60 code points) live in `name.ts`. */
const NAME_GUARD_LENGTH = 200;

const groupKey = Type.Union(GROUP_KEYS.map((key) => Type.Literal(key)));
const metricKey = Type.Union(METRIC_KEYS.map((key) => Type.Literal(key)));

/** Order is kept: it is the column order of the stats grid. */
export const SavedViewBody = Type.Object(
  {
    name: Type.String({ maxLength: NAME_GUARD_LENGTH }),
    groupBy: Type.Array(groupKey, {
      minItems: 1,
      maxItems: GROUP_KEYS.length,
      uniqueItems: true,
    }),
    metrics: Type.Array(metricKey, { maxItems: METRIC_KEYS.length, uniqueItems: true }),
  },
  { additionalProperties: false },
);
export type SavedViewBody = Static<typeof SavedViewBody>;

export const SavedViewParams = Type.Object(
  // Any short string: a malformed id gets the same 404 as another user's id
  { id: Type.String({ minLength: 1, maxLength: ID_PARAM_MAX_LENGTH }) },
  { additionalProperties: false },
);
export type SavedViewParams = Static<typeof SavedViewParams>;

/** What the owner sees; never the user id or the name key. */
export const SavedView = Type.Object({
  id: Type.String(),
  name: Type.String(),
  groupBy: Type.Array(Type.String()),
  metrics: Type.Array(Type.String()),
  createdAt: Type.String({ format: "date-time" }),
  updatedAt: Type.String({ format: "date-time" }),
});

export const SavedViewList = Type.Object({ items: Type.Array(SavedView) });
