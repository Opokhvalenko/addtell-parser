import type { FastifyInstance } from "fastify";
import { parseCountResult, prop } from "../../../utils/mongo-count.js";
import { FREQUENCY_COUNTER_COLLECTION } from "../../../utils/mongo-ttl.js";

/** MongoDB's code for a duplicate `_id`: another bid created the same counter first. */
const DUPLICATE_KEY = 11000;

type RaiseOutcome = "counted" | "full" | "duplicate";

/**
 * Reads the answer of a one-statement `update`. A duplicate key comes back as a write error,
 * not a throw; any other write error is thrown, as is an answer without a count.
 */
function readUpdate(res: unknown): RaiseOutcome {
  const writeErrors = prop(res, "writeErrors");
  if (Array.isArray(writeErrors) && writeErrors.length > 0) {
    if (writeErrors.length === 1 && prop(writeErrors[0], "code") === DUPLICATE_KEY) {
      return "duplicate";
    }
    throw new Error("frequency counter update failed");
  }
  if (prop(res, "writeConcernError") !== undefined) {
    throw new Error("frequency counter update not acknowledged");
  }
  if (parseCountResult(res) === 1) return "counted";
  return "full";
}

/** Adds one; a counter created by this update also gets its expiry. */
function raiseUpdate(expiresAt?: Date) {
  const $inc = { n: 1 };
  if (expiresAt === undefined) return { $inc };
  return { $inc, $setOnInsert: { expiresAt: { $date: expiresAt.toISOString() } } };
}

/** Frequency counter documents: `{ _id, n, expiresAt }`, one per visitor, line item and window. */
export function frequencyCounterRepo(app: FastifyInstance) {
  return {
    /**
     * One conditional `$inc`: raised only while `n` is below the cap. With `expiresAt` it may
     * create the counter (`n` = 1). "full" means not raised: at the cap, or no counter to raise.
     */
    raise: async (id: string, cap: number, expiresAt?: Date): Promise<RaiseOutcome> => {
      const res = await app.prisma.$runCommandRaw({
        update: FREQUENCY_COUNTER_COLLECTION,
        updates: [
          {
            q: { _id: id, n: { $lt: cap } },
            u: raiseUpdate(expiresAt),
            upsert: expiresAt !== undefined,
          },
        ],
      });
      return readUpdate(res);
    },

    /** The counter's `n`, or null when there is no counter. */
    read: async (id: string): Promise<number | null> => {
      const res = await app.prisma.$runCommandRaw({
        find: FREQUENCY_COUNTER_COLLECTION,
        filter: { _id: id },
        projection: { n: 1 },
        limit: 1,
      });
      const batch = prop(prop(res, "cursor"), "firstBatch");
      if (!Array.isArray(batch)) throw new Error("unexpected answer to the find command");
      if (batch.length === 0) return null;
      const n = prop(batch[0], "n");
      if (typeof n !== "number") throw new Error("frequency counter without a count");
      return n;
    },
  };
}
