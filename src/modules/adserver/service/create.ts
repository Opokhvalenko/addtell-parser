import type { FastifyInstance } from "fastify";
import {
  assertCreativeHtmlBounds,
  assertCreativeImageSides,
  resolveCreative,
} from "../creative.js";
import type { LineItemBody } from "../schemas.js";
import { normalizeGeo, normalizeSizes, validateCpm, validateText } from "../utils/validate.js";
import { deleteCreativeIfUnused } from "./manage.js";
import { makeRoomForLineItem } from "./quota.js";

/**
 * A schema-checked line item body, from JSON or from the form, plus the form's optional image.
 * `active` is internal (the demo set creates a paused ad in one write): it is not in the body
 * schema, so a user's request cannot set it.
 */
export type NewLineItem = LineItemBody & { image?: Buffer | null; active?: boolean };

/** Width and height of the first size, used as the size of an HTML creative. */
export function firstSize(sizes: readonly string[]): { w: number; h: number } {
  const [w = 0, h = 0] = (sizes[0] ?? "").split("x").map(Number);
  return { w, h };
}

export async function createLineItem(
  app: FastifyInstance,
  ownerId: string,
  input: NewLineItem,
): Promise<{ id: string }> {
  // Before the cap: a refused request must not prune the demo account's ads or add a creative
  validateText(input);
  validateCpm(input.minCpm, input.maxCpm);
  // Before the cap too: hostile markup or a huge picture must not prune the demo account's ads
  if (input.html !== undefined) assertCreativeHtmlBounds(input.html);
  // A file next to an existing creative is not used
  if (input.image && !input.creativeId) assertCreativeImageSides(input.image);
  const sizes = normalizeSizes(input.sizes);

  // Ids are stored in lower case; "AB12…" must compare equal to the stored "ab12…" below
  const reusedCreativeId = input.creativeId?.toLowerCase();

  // The line item cap first: a refused line item must not leave a new creative behind.
  // For the shared demo account this may prune old ads before the creative is checked; anyone
  // can delete demo ads anyway, so a failing request costs nothing new
  await makeRoomForLineItem(app, ownerId, reusedCreativeId);
  const creativeId = await resolveCreative(app, {
    ownerId,
    creativeId: reusedCreativeId,
    image: input.image ?? null,
    html: input.html,
    size: firstSize(sizes),
  });

  try {
    return await app.prisma.lineItem.create({
      data: lineItemData(ownerId, input, sizes, creativeId),
      select: { id: true },
    });
  } catch (error) {
    // A creative made for this request would otherwise count against the cap with no ad to delete
    if (creativeId !== reusedCreativeId) await removeNewCreative(app, ownerId, creativeId);
    throw error;
  }
}

/** Cleanup after a failed create; its own failure is logged so the original error is reported. */
async function removeNewCreative(app: FastifyInstance, ownerId: string, creativeId: string) {
  try {
    await deleteCreativeIfUnused(app, ownerId, creativeId);
  } catch (err) {
    app.log.warn({ err, creativeId }, "adserver: creative left after a failed line item create");
  }
}

function lineItemData(ownerId: string, input: NewLineItem, sizes: string[], creativeId: string) {
  return {
    ownerId,
    name: input.name.trim(),
    sizes,
    adType: input.adType,
    geo: normalizeGeo(input.geo),
    minCpm: input.minCpm ?? null,
    maxCpm: input.maxCpm ?? null,
    frequencyPerDay: input.frequencyPerDay ?? null,
    creativeId,
    active: input.active ?? true,
  };
}
