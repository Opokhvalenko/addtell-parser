/**
 * `prisma db push`, then restores the TTL indexes it drops (Prisma cannot declare them; without
 * this, old frequency counters, events and refresh tokens are kept until the next server start).
 * The target check and the TTL settings come first, so a refused or misconfigured run changes
 * nothing.
 *
 *   npm run db:push              local database
 *   npm run db:push -- --yes     any other host (production)
 */
import { execFileSync } from "node:child_process";
import { assertWritableDatabase, failWith } from "./lib/database-target.js";
import { restoreTtlIndexes, ttlSpecsFromEnv } from "./lib/ttl-indexes.js";

const SCRIPT = "db-push";

assertWritableDatabase(SCRIPT);
const specs = ttlSpecsFromEnv();

try {
  // The local Prisma CLI, the same one `npx prisma` would run
  execFileSync("npx", ["--no-install", "prisma", "db", "push"], { stdio: "inherit" });
} catch (error: unknown) {
  // Exit code or signal of prisma, or why npx could not run (e.g. ENOENT); prisma printed its own
  const field = (name: string): unknown =>
    error instanceof Error && name in error ? Reflect.get(error, name) : undefined;
  const signal = field("signal");
  const status = field("status");
  const cause =
    typeof signal === "string"
      ? `killed by ${signal}`
      : typeof status === "number"
        ? `exit code ${status}`
        : error instanceof Error
          ? error.message
          : String(error);
  failWith(SCRIPT, `prisma db push failed (${cause}); the TTL indexes were not touched`);
}

await restoreTtlIndexes(specs, (line) => process.stdout.write(`${SCRIPT}: ${line}\n`));
