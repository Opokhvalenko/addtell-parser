import type { PrismaClient } from "@prisma/client";
import { normalizeEmail } from "../../src/modules/auth/service.js";

export interface UserEmailRow {
  id: string;
  email: string;
}

/** The two queries the migration needs; the script passes Prisma, a test can pass a fake. */
export interface UserEmailStore {
  listUsers(): Promise<UserEmailRow[]>;
  /** Sets `email` only while the row still holds `from`; resolves with the rows changed (0 or 1). */
  setEmail(id: string, from: string, email: string): Promise<number>;
}

/** The store on a real database. The write is a compare-and-set on the email read earlier. */
export function prismaEmailStore(prisma: PrismaClient): UserEmailStore {
  return {
    listUsers: () => prisma.user.findMany({ select: { id: true, email: true } }),
    setEmail: async (id, from, email) =>
      (await prisma.user.updateMany({ where: { id, email: from }, data: { email } })).count,
  };
}

export interface LowercaseReport {
  users: number;
  /** Rows whose email is not in normalized form. */
  notNormalized: number;
  /**
   * Emails that two rows would share once normalized (none of their rows is changed), plus
   * rows whose target was registered by someone else during the run.
   */
  collisions: number;
  /** Rows that can be normalized safely (dry run) or were normalized (apply). */
  lowercased: number;
  /** Rows changed by someone else between the read and the write; left as they are. */
  changedMeanwhile: number;
}

function isUniqueViolation(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && error.code === "P2002";
}

/**
 * Brings every email to the form the server looks up (`normalizeEmail`). Rows that would end
 * up sharing an email are never touched: deciding which account wins is the operator's call.
 */
export async function lowercaseEmails(
  store: UserEmailStore,
  apply: boolean,
): Promise<LowercaseReport> {
  const users = await store.listUsers();
  const byTarget = new Map<string, UserEmailRow[]>();
  for (const user of users) {
    const target = normalizeEmail(user.email);
    const group = byTarget.get(target);
    if (group) group.push(user);
    else byTarget.set(target, [user]);
  }

  const report: LowercaseReport = {
    users: users.length,
    notNormalized: users.filter((user) => user.email !== normalizeEmail(user.email)).length,
    collisions: 0,
    lowercased: 0,
    changedMeanwhile: 0,
  };

  for (const [target, rows] of byTarget) {
    // The unique index allows at most one row already equal to the target, so two or more
    // rows always means at least one would collide
    if (rows.length > 1) {
      report.collisions++;
      continue;
    }
    const [row] = rows;
    if (!row || row.email === target) continue;
    if (!apply) {
      report.lowercased++;
      continue;
    }
    try {
      const changed = await store.setEmail(row.id, row.email, target);
      if (changed === 1) report.lowercased++;
      else report.changedMeanwhile++;
    } catch (error: unknown) {
      // Someone registered the target after the read
      if (!isUniqueViolation(error)) throw error;
      report.collisions++;
    }
  }
  return report;
}

/** The database could not be read or written; nothing is known about the rows. */
export const EXIT_FAILED = 1;
export const EXIT_COLLISIONS = 2;
/** Rows changed by someone else during the run; a second run picks them up. */
export const EXIT_RUN_AGAIN = 3;
/** After --apply, a configured operator or demo account is still not found by its exact email. */
export const EXIT_ACCOUNTS_MISSING = 4;

/** Collisions need a person; a row changed meanwhile only needs another run. */
export function exitCodeFor(report: LowercaseReport): number {
  if (report.collisions > 0) return EXIT_COLLISIONS;
  if (report.changedMeanwhile > 0) return EXIT_RUN_AGAIN;
  return 0;
}

/**
 * How many of `emails` an exact lookup finds. The operator and demo accounts are looked up
 * this way, so after the run every configured one must be found.
 */
export function countFoundExactly(prisma: PrismaClient, emails: string[]): Promise<number> {
  return prisma.user.count({ where: { email: { in: emails.map(normalizeEmail) } } });
}

/** What a code looks like (P2010, ECONNREFUSED); anything else could be a message. */
const ERROR_CODE_SHAPE = /^[A-Z][A-Z0-9_]{1,31}$/;

/**
 * Only the error code: a Prisma message can quote the database URL or a row's email. Query errors
 * carry `code`; connection errors at start-up carry `errorCode` (P1001) instead. A value that is
 * not code-shaped is never printed.
 */
export function errorCode(error: unknown): string {
  if (!error || typeof error !== "object") return "unexpected error";
  for (const key of ["code", "errorCode"]) {
    const value: unknown = Reflect.get(error, key);
    if (typeof value === "string" && ERROR_CODE_SHAPE.test(value)) return value;
  }
  return "unexpected error";
}
