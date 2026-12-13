/**
 * Restores the TTL indexes without pushing the schema (the server also does it on start).
 * `npm run db:push` runs the same restore right after `prisma db push`.
 *
 *   npx tsx --env-file-if-exists=.env scripts/ensure-ttl-indexes.ts          local database
 *   npx tsx --env-file-if-exists=.env scripts/ensure-ttl-indexes.ts --yes    any other host
 */
import { assertWritableDatabase } from "./lib/database-target.js";
import { restoreTtlIndexes, ttlSpecsFromEnv } from "./lib/ttl-indexes.js";

const SCRIPT = "ensure-ttl-indexes";

assertWritableDatabase(SCRIPT);
await restoreTtlIndexes(ttlSpecsFromEnv(), (line) => process.stdout.write(`${SCRIPT}: ${line}\n`));
