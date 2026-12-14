/**
 * Lowercases emails stored before registration normalized them: login and registration look an
 * email up exactly, so a mixed-case row could no longer sign in. Prints counts only, never an
 * email or an id. Rows that would share an email are left as they are and make it exit 2; rows
 * changed by someone else during the run make it exit 3 (run it again). It also says whether the
 * configured operator and demo accounts are found by their exact email, which the server needs;
 * after --apply a missing one makes it exit 4. It reads PUBLIC_AD_OWNER_EMAILS and
 * DEMO_ACCOUNT_EMAIL from this shell, so run it with the production values.
 *
 *   npm run migrate:lowercase-emails                       local database, dry run
 *   npm run migrate:lowercase-emails -- --apply            local database, writes
 *   npm run migrate:lowercase-emails -- --yes [--apply]    any other host (production)
 */
import { PrismaClient } from "@prisma/client";
import { publicOwnerEmails } from "../src/config/accounts.js";
import { assertWritableDatabase, failWith } from "./lib/database-target.js";
import {
  countFoundExactly,
  EXIT_ACCOUNTS_MISSING,
  EXIT_COLLISIONS,
  EXIT_FAILED,
  EXIT_RUN_AGAIN,
  errorCode,
  exitCodeFor,
  lowercaseEmails,
  prismaEmailStore,
} from "./lib/lowercase-emails.js";

const SCRIPT = "lowercase-emails";
const KNOWN_FLAGS = new Set(["--yes", "--apply"]);

function report(line: string): void {
  process.stdout.write(`${SCRIPT}: ${line}\n`);
}

/** `found N of M`, or says plainly that nothing was configured, so 0 of 0 never reads as a pass. */
function foundLine(label: string, found: number, configured: number): string {
  return configured === 0
    ? `${label}: none configured in this environment, not checked`
    : `${label} found by exact email: ${found} of ${configured}`;
}

async function main(): Promise<number> {
  const unknown = process.argv.slice(2).filter((arg) => !KNOWN_FLAGS.has(arg));
  if (unknown.length > 0) failWith(SCRIPT, "unknown option; use --yes and/or --apply");
  assertWritableDatabase(SCRIPT);
  const apply = process.argv.includes("--apply");

  let prisma: PrismaClient | undefined;
  try {
    // No Prisma logging: its lines could quote the host or a row; errors go through errorCode
    prisma = new PrismaClient({ log: [] });
    const result = await lowercaseEmails(prismaEmailStore(prisma), apply);
    report(`${result.users} users, ${result.notNormalized} emails not in lower case`);
    report(`${result.collisions} emails that another account holds or would share once lowercased`);
    if (apply) {
      report(`lowercased ${result.lowercased}, changed by someone else ${result.changedMeanwhile}`);
    } else {
      report(`dry run: ${result.lowercased} would be lowercased (add --apply to write)`);
    }

    // Counts only: the configured emails are not printed either. A repeated one counts once.
    const operators = [
      ...new Set(
        publicOwnerEmails({
          PUBLIC_AD_OWNER_EMAILS: process.env.PUBLIC_AD_OWNER_EMAILS ?? "",
        }),
      ),
    ];
    const demo = process.env.DEMO_ACCOUNT_EMAIL?.trim();
    const demoEmails = demo ? [demo] : [];
    const operatorsFound = await countFoundExactly(prisma, operators);
    const demoFound = await countFoundExactly(prisma, demoEmails);
    report(foundLine("operator accounts", operatorsFound, operators.length));
    report(foundLine("demo account", demoFound, demoEmails.length));

    const code = exitCodeFor(result);
    if (code === EXIT_COLLISIONS) {
      report("accounts sharing an email were not changed: decide which to keep, then run again");
      return code;
    }
    if (code === EXIT_RUN_AGAIN) {
      report("some accounts changed during the run: run again to lowercase them");
      return code;
    }
    // A dry run may still miss them: they are found once --apply has lowercased the rows
    const missing = operatorsFound < operators.length || demoFound < demoEmails.length;
    if (apply && missing) {
      report("a configured operator or demo account is not found: do not deploy until it is");
      return EXIT_ACCOUNTS_MISSING;
    }
    if (missing) {
      report("a dry run does not fail on missing accounts; run --apply, which does");
    }
    return code;
  } catch (error: unknown) {
    // Returned, not process.exit(): the connection is still closed below
    process.stderr.write(`${SCRIPT}: failed (${errorCode(error)})\n`);
    if (apply) {
      process.stderr.write(`${SCRIPT}: some rows may already be changed; run the dry run again\n`);
    }
    return EXIT_FAILED;
  } finally {
    // A failing disconnect must not replace the exit code or print a raw error
    await prisma?.$disconnect().catch(() => undefined);
  }
}

process.exitCode = await main();
