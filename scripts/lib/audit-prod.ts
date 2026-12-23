import { spawnSync } from "node:child_process";
import { checkAudit } from "./audit-allowlist.js";

/** What the gate needs from one `npm audit` run. */
export type AuditRun = {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  error?: Error;
};

export type AuditIo = {
  /** Runs `npm audit --omit=dev --json`. */
  run: () => AuditRun;
  allowlistText: string;
  /** UTC date, `YYYY-MM-DD`. */
  today: string;
  out: (line: string) => void;
  err: (line: string) => void;
};

/** The report of a large tree is a few MB; the default 1 MB buffer would cut it (ENOBUFS). */
export const AUDIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
export const AUDIT_TIMEOUT_MS = 120_000;
export const AUDIT_EXIT_PASSED = 0;
export const AUDIT_EXIT_FAILED = 1;

/** The real run. No shell: `npm` resolves on Linux (CI) and macOS; Windows would need `npm.cmd`. */
export function runNpmAudit(): AuditRun {
  const result = spawnSync("npm", ["audit", "--omit=dev", "--json"], {
    encoding: "utf8",
    maxBuffer: AUDIT_MAX_BUFFER_BYTES,
    timeout: AUDIT_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const run: AuditRun = {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
  };
  if (result.error) run.error = result.error;
  return run;
}

/**
 * Runs the audit and judges it. npm exits 1 whenever it reports anything, so its status is not
 * the verdict; a run that did not finish, or an answer that is not a report, fails the gate.
 */
export function auditProd(io: AuditIo): number {
  const run = io.run();
  if (run.error || run.signal !== null || run.status === null) {
    const reason = run.error?.message ?? `stopped by ${run.signal ?? "an unknown cause"}`;
    io.err(`npm audit did not finish: ${reason}`);
    return AUDIT_EXIT_FAILED;
  }
  let report: unknown;
  let allowlist: unknown;
  try {
    report = JSON.parse(run.stdout);
  } catch {
    io.err(`npm audit did not answer JSON (exit ${run.status})`);
    return AUDIT_EXIT_FAILED;
  }
  try {
    allowlist = JSON.parse(io.allowlistText);
  } catch {
    io.err("audit-allowlist.json is not valid JSON");
    return AUDIT_EXIT_FAILED;
  }
  let verdict: ReturnType<typeof checkAudit>;
  try {
    verdict = checkAudit(report, allowlist, io.today);
  } catch (error: unknown) {
    io.err(error instanceof Error ? error.message : String(error));
    return AUDIT_EXIT_FAILED;
  }
  for (const a of verdict.blocking) {
    io.err(`blocking: ${a.id} (${a.severity}) in ${a.package}: ${a.title}`);
  }
  for (const e of verdict.expired) {
    io.err(
      `expired on ${e.expires}: ${e.id} in ${e.package}: fix the dependency or renew with a reason`,
    );
  }
  for (const e of verdict.unused) {
    io.err(`no longer reported: ${e.id} in ${e.package}: remove it from audit-allowlist.json`);
  }
  const failed = verdict.blocking.length + verdict.expired.length + verdict.unused.length > 0;
  io.out(
    failed
      ? "production dependencies: gate failed"
      : "production dependencies: no high or critical advisory outside the allowlist",
  );
  return failed ? AUDIT_EXIT_FAILED : AUDIT_EXIT_PASSED;
}
