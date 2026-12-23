/**
 * CI gate for production dependencies: `npm audit --omit=dev`, where a high or critical
 * advisory fails unless `audit-allowlist.json` lists it with an unexpired date. An expired
 * entry, or one npm no longer reports, fails too, so the list never outlives its reason.
 *
 *   npm run audit:prod
 */
import { readFileSync } from "node:fs";
import { auditProd, runNpmAudit } from "./lib/audit-prod.js";

const SCRIPT = "audit-prod";
const ALLOWLIST_FILE = new URL("../audit-allowlist.json", import.meta.url);
const ISO_DATE_LENGTH = 10;

process.exitCode = auditProd({
  run: runNpmAudit,
  allowlistText: readFileSync(ALLOWLIST_FILE, "utf8"),
  today: new Date().toISOString().slice(0, ISO_DATE_LENGTH),
  out: (line) => process.stdout.write(`${SCRIPT}: ${line}\n`),
  err: (line) => process.stderr.write(`${SCRIPT}: ${line}\n`),
});
