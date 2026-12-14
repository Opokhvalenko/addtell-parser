import { PrismaClient } from "@prisma/client";
import { loadConfigKeys } from "../../src/config/index.js";
import { ensureTtlIndex, type TtlIndexSpec, ttlIndexSpecs } from "../../src/utils/mongo-ttl.js";

/**
 * The TTL indexes as the server configures them. Only the variables they depend on are read, so
 * a database-only environment (no JWT or cookie secrets) is enough. Call before changing anything:
 * a bad value then stops the run before `prisma db push` drops the indexes.
 */
export function ttlSpecsFromEnv(): TtlIndexSpec[] {
  return ttlIndexSpecs(
    loadConfigKeys(["FREQUENCY_WINDOW_HOURS", "ANALYTICS_RETENTION_DAYS", "ANALYTICS_STORE"]),
  );
}

/** Creates or updates every index in `specs`, printing one line per index. */
export async function restoreTtlIndexes(
  specs: readonly TtlIndexSpec[],
  report: (line: string) => void,
): Promise<void> {
  const prisma = new PrismaClient();
  try {
    for (const spec of specs) {
      const outcome = await ensureTtlIndex(prisma, spec);
      const note =
        outcome.action === "rebuilt" ? "rebuilt: collMod refused, check the index" : outcome.action;
      report(`${spec.collection}.${spec.field}_ttl = ${spec.seconds} s (${note})`);
    }
  } finally {
    await prisma.$disconnect();
  }
}
