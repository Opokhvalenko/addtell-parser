import { isLocalDatabaseUrl, remoteHostsLabel } from "../../src/config/database.js";

/** Prints `<script>: <message>` and stops the process with exit code 1. */
export function failWith(script: string, message: string): never {
  process.stderr.write(`${script}: ${message}\n`);
  process.exit(1);
}

/**
 * Stops a write script unless DATABASE_URL is a local host, or `--yes` was passed. Hosts are read
 * the way the Mongo driver reads them (the parser the app start-up guard uses). A URL that is not
 * a plain `mongodb://` URL (e.g. `mongodb+srv` for Atlas) counts as not local, so production
 * one-offs need `--yes`. Nothing connects before this.
 */
export function assertWritableDatabase(script: string): void {
  const url = process.env.DATABASE_URL;
  if (!url) failWith(script, "DATABASE_URL is not set");
  if (isLocalDatabaseUrl(url) || process.argv.includes("--yes")) return;
  failWith(
    script,
    `the database is not local; run again with --yes to write to it (got ${remoteHostsLabel(url)})`,
  );
}
