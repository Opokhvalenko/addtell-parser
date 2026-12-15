import type { Prisma } from "@prisma/client";
import type { RawCommandClient } from "./mongo-ttl.js";

/** A unique index the app relies on; `name` is the one Prisma gives the same `@@unique`. */
export type UniqueIndexSpec = {
  collection: string;
  /** Field → 1 (ascending), in index order. */
  keys: Record<string, 1>;
  name: string;
};

/**
 * Creates a unique index. Prisma creates a `@@unique` only on `prisma db push`, which neither
 * Render nor the test DB runs, so the startup hook calls this. Idempotent: an equal index is a
 * no-op; an index with this name and other options makes MongoDB throw (IndexOptionsConflict),
 * and the caller logs it. Creates the collection when it is missing.
 */
export async function ensureUniqueIndex(
  client: RawCommandClient,
  spec: UniqueIndexSpec,
): Promise<void> {
  await client.$runCommandRaw({
    createIndexes: spec.collection,
    indexes: [{ key: spec.keys as Prisma.InputJsonObject, name: spec.name, unique: true }],
  });
}
