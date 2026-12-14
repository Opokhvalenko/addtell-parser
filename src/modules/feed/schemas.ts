import type { Static } from "@sinclair/typebox";
import { Type } from "@sinclair/typebox";

export const FeedQuerySchema = Type.Object(
  {
    url: Type.Optional(Type.String({ format: "uri" })),
  },
  { additionalProperties: false },
);
export type FeedQuery = Static<typeof FeedQuerySchema>;

export const FeedItemSchema = Type.Object(
  {
    id: Type.String(),
    feedId: Type.String(),
    title: Type.String(),
    link: Type.String(),
    guid: Type.Optional(Type.String()),
    content: Type.Optional(Type.String()),
    // ISO 8601; absent when the source gave no (valid) date
    pubDate: Type.Optional(Type.String({ format: "date-time" })),
    createdAt: Type.String({ format: "date-time" }),
  },
  { additionalProperties: false },
);
export type FeedItemResponse = Static<typeof FeedItemSchema>;

export const FeedResponseSchema = Type.Object(
  {
    url: Type.String({ format: "uri" }),
    title: Type.Optional(Type.String()),
    items: Type.Array(FeedItemSchema),
  },
  { additionalProperties: false },
);
export type FeedResponse = Static<typeof FeedResponseSchema>;

export const ArticleQuerySchema = Type.Object(
  { url: Type.String({ format: "uri" }) },
  { additionalProperties: false },
);
export type ArticleQuery = Static<typeof ArticleQuerySchema>;

/** A feed item id: a MongoDB ObjectId, checked before any database read. */
export const ArticleParamsSchema = Type.Object(
  { id: Type.String({ pattern: "^[0-9a-f]{24}$" }) },
  { additionalProperties: false },
);
export type ArticleParams = Static<typeof ArticleParamsSchema>;

export const ArticleResponseSchema = Type.Object(
  {
    url: Type.String({ format: "uri" }),
    title: Type.String(),
    content: Type.String(),
  },
  { additionalProperties: false },
);
export type ArticleResponse = Static<typeof ArticleResponseSchema>;
