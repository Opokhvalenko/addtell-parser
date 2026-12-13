const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Prints `<script>: <message>` and stops the process with exit code 1. */
export function failWith(script: string, message: string): never {
  process.stderr.write(`${script}: ${message}\n`);
  process.exit(1);
}

/**
 * Stops a write script unless DATABASE_URL is a local host, or `--yes` was passed. The local
 * .env may point at production, so writing there must be explicit. Nothing connects before this.
 */
export function assertWritableDatabase(script: string): void {
  const url = process.env.DATABASE_URL;
  if (!url) failWith(script, "DATABASE_URL is not set");
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    failWith(script, "DATABASE_URL is not a valid URL");
  }
  if (!LOCAL_HOSTS.has(host) && !process.argv.includes("--yes")) {
    failWith(script, "the database is not local; run again with --yes to write to it");
  }
}
