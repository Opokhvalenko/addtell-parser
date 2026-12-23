/**
 * The production dependency gate of CI: `npm audit` findings judged against a short allowlist
 * of known advisories, each with a reason and an expiry date. `npm audit` itself has no way to
 * skip one advisory, and ABE-R44 has no fix yet (domutils 4 breaks cheerio 1.2.0).
 *
 * Pure: the report and the allowlist come in as parsed JSON, `today` as `YYYY-MM-DD`. Anything
 * not of the expected shape throws, so a changed npm report never passes silently.
 */

const SEVERITIES = ["info", "low", "moderate", "high", "critical"] as const;
type Severity = (typeof SEVERITIES)[number];
/** As `npm audit --audit-level=high`: these fail the gate unless allowlisted. */
const BLOCKING_SEVERITIES: ReadonlySet<Severity> = new Set(["high", "critical"]);

const GHSA_ID = /^GHSA(-[a-z0-9]{4}){3}$/;
const GHSA_IN_URL = /\/(GHSA(?:-[a-z0-9]{4}){3})$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ENTRY_KEYS = ["id", "package", "reason", "expires"] as const;

export type Advisory = { id: string; package: string; severity: Severity; title: string };
export type AllowlistEntry = { id: string; package: string; reason: string; expires: string };
export type AuditVerdict = {
  /** High or critical, and not allowlisted or allowlisted with an expired entry. */
  blocking: Advisory[];
  /** Entries past their date: renew them with a reason, or fix the dependency. */
  expired: AllowlistEntry[];
  /** Entries npm no longer reports: the fix has landed, so the entry must go. */
  unused: AllowlistEntry[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSeverity(value: unknown): value is Severity {
  return SEVERITIES.some((severity) => severity === value);
}

/** A real calendar date: `2027-02-30` is refused, not rolled over to March. */
export function isIsoDate(value: string): boolean {
  const match = ISO_DATE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

const keyOf = (id: string, pkg: string) => `${id} ${pkg}`;

/** Every advisory object of the report, once per (id, package); strings in `via` only link packages. */
export function advisoriesOf(report: unknown): Advisory[] {
  if (!isRecord(report) || !isRecord(report.vulnerabilities) || !isRecord(report.metadata)) {
    throw new Error("npm audit report: no vulnerabilities/metadata (an npm error?)");
  }
  if (!isRecord(report.metadata.vulnerabilities)) {
    throw new Error("npm audit report: metadata.vulnerabilities missing");
  }
  const found = new Map<string, Advisory>();
  for (const [name, vulnerability] of Object.entries(report.vulnerabilities)) {
    if (!isRecord(vulnerability) || !Array.isArray(vulnerability.via)) {
      throw new Error(`npm audit report: ${name} has no via list`);
    }
    for (const via of vulnerability.via) {
      if (typeof via === "string") continue;
      if (!isRecord(via) || typeof via.url !== "string" || typeof via.name !== "string") {
        throw new Error(`npm audit report: an advisory of ${name} has no url or package`);
      }
      const id = GHSA_IN_URL.exec(via.url)?.[1];
      if (id === undefined) throw new Error(`npm audit report: not a GHSA url: ${via.url}`);
      if (!isSeverity(via.severity)) {
        throw new Error(`npm audit report: unknown severity for ${id}: ${String(via.severity)}`);
      }
      const title = typeof via.title === "string" ? via.title : "";
      found.set(keyOf(id, via.name), { id, package: via.name, severity: via.severity, title });
    }
  }
  return [...found.values()];
}

/** The allowlist file, checked strictly: exact keys, GHSA ids, real dates, no duplicates. */
export function parseAllowlist(allowlist: unknown): AllowlistEntry[] {
  if (!isRecord(allowlist) || !Array.isArray(allowlist.advisories)) {
    throw new Error("allowlist: expected { advisories: [...] }");
  }
  if (Object.keys(allowlist).length !== 1) throw new Error("allowlist: unknown top-level key");
  const seen = new Set<string>();
  return allowlist.advisories.map((entry: unknown, index): AllowlistEntry => {
    const where = `allowlist entry ${index}`;
    if (!isRecord(entry)) throw new Error(`${where}: not an object`);
    const keys = Object.keys(entry).sort();
    if (keys.join() !== [...ENTRY_KEYS].sort().join()) {
      throw new Error(`${where}: keys must be exactly ${ENTRY_KEYS.join(", ")}`);
    }
    const { id, package: pkg, reason, expires } = entry;
    if (typeof id !== "string" || !GHSA_ID.test(id))
      throw new Error(`${where}: id is not a GHSA id`);
    if (typeof pkg !== "string" || pkg.trim() === "") throw new Error(`${where}: package is empty`);
    if (typeof reason !== "string" || reason.trim() === "")
      throw new Error(`${where}: reason is empty`);
    if (typeof expires !== "string" || !isIsoDate(expires)) {
      throw new Error(`${where}: expires is not a YYYY-MM-DD date`);
    }
    if (seen.has(id)) throw new Error(`${where}: ${id} is listed twice`);
    seen.add(id);
    return { id, package: pkg, reason, expires };
  });
}

/** Judges a parsed `npm audit --json` report against the allowlist on `today` (UTC, `YYYY-MM-DD`). */
export function checkAudit(report: unknown, allowlist: unknown, today: string): AuditVerdict {
  if (!isIsoDate(today)) throw new Error(`today is not a YYYY-MM-DD date: ${today}`);
  const advisories = advisoriesOf(report);
  const entries = parseAllowlist(allowlist);
  // ISO dates compare as strings; an entry is still valid on its own date
  const expired = entries.filter((entry) => entry.expires < today);
  const valid = new Set(
    entries.filter((entry) => entry.expires >= today).map((e) => keyOf(e.id, e.package)),
  );
  const reported = new Set(advisories.map((a) => keyOf(a.id, a.package)));
  return {
    blocking: advisories.filter(
      (a) => BLOCKING_SEVERITIES.has(a.severity) && !valid.has(keyOf(a.id, a.package)),
    ),
    expired,
    unused: entries.filter((entry) => !reported.has(keyOf(entry.id, entry.package))),
  };
}
