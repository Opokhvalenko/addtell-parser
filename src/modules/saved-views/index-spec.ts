import type { FastifyBaseLogger } from "fastify";
import { ensureUniqueIndex, type UniqueIndexSpec } from "../../utils/mongo-index.js";
import type { RawCommandClient } from "../../utils/mongo-ttl.js";

/** Same name, keys and options as Prisma's `@@unique([userId, nameKey])`, so `db push` keeps it. */
export const SAVED_VIEW_UNIQUE_INDEX: UniqueIndexSpec = {
  collection: "SavedView",
  keys: { userId: 1, nameKey: 1 },
  name: "SavedView_userId_nameKey_key",
};

/**
 * Startup hook: never throws. Without the index the service's name check still blocks
 * sequential duplicates; only parallel saves of one name could both pass.
 */
export async function ensureSavedViewIndex(
  client: RawCommandClient,
  log: Pick<FastifyBaseLogger, "info" | "error">,
): Promise<boolean> {
  try {
    await ensureUniqueIndex(client, SAVED_VIEW_UNIQUE_INDEX);
    log.info("saved views: unique index ready");
    return true;
  } catch (err) {
    log.error({ err }, "saved views: could not ensure the unique name index");
    return false;
  }
}
