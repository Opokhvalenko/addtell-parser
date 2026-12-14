import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import {
  EXIT_ACCOUNTS_MISSING,
  EXIT_COLLISIONS,
  EXIT_RUN_AGAIN,
  errorCode,
  exitCodeFor,
  lowercaseEmails,
  prismaEmailStore,
  type UserEmailStore,
} from "../scripts/lib/lowercase-emails.js";
import { closeTestApp, createAccount, createTestApp } from "./setup.js";

const run = promisify(execFile);
const SCRIPT = "scripts/lowercase-emails.ts";
const BACKEND_ROOT = join(import.meta.dirname, "..");
const PASSWORD = "legacy-password-4";
/** The name Prisma gives the index of `email String @unique`. */
const EMAIL_INDEX = "User_email_key";

/** Runs the script in its own process; resolves with the exit code and both outputs. */
async function migrate(env: Record<string, string>, args: string[] = []) {
  try {
    const { stdout, stderr } = await run(process.execPath, ["--import", "tsx", SCRIPT, ...args], {
      cwd: BACKEND_ROOT,
      // No Node warnings: stderr is compared exactly, to prove only the error code is printed
      env: { PATH: process.env.PATH ?? "", NODE_NO_WARNINGS: "1", ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (error: unknown) {
    const field = (name: string): unknown =>
      error instanceof Error && name in error ? Reflect.get(error, name) : undefined;
    const code = field("code");
    const stdout = field("stdout");
    const stderr = field("stderr");
    return {
      code: typeof code === "number" ? code : -1,
      stdout: typeof stdout === "string" ? stdout : "",
      stderr: typeof stderr === "string" ? stderr : "",
    };
  }
}

describe("migrate:lowercase-emails", () => {
  let app: FastifyInstance;
  const testDb = () => ({ DATABASE_URL: process.env.DATABASE_URL ?? "" });

  /** Every email in the database, sorted, to compare before and after a run. */
  const emails = async () =>
    (await app.prisma.user.findMany({ select: { email: true } })).map((u) => u.email).sort();

  /** The script's own store, on the test database. */
  const realStore = (): UserEmailStore => prismaEmailStore(app.prisma);

  // The test database gets no schema push, so it lacks the unique index production has
  // (`email String @unique`). The race below needs it to fail the write the way prod would.
  // Dropped afterwards only if this file created it, so a database that already has it keeps it.
  let createdIndex = false;
  before(async () => {
    app = await createTestApp();
    // Rows left by other test files could share an email and make the unique index fail
    await app.prisma.refreshToken.deleteMany();
    await app.prisma.user.deleteMany();
    const res = await app.prisma.$runCommandRaw({
      createIndexes: "User",
      indexes: [{ key: { email: 1 }, name: EMAIL_INDEX, unique: true }],
    });
    const count = (key: string): number => {
      const value: unknown = res[key];
      return typeof value === "number" ? value : 0;
    };
    createdIndex = count("numIndexesAfter") > count("numIndexesBefore");
  });
  after(async () => {
    if (createdIndex) await app.prisma.$runCommandRaw({ dropIndexes: "User", index: EMAIL_INDEX });
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.refreshToken.deleteMany();
    await app.prisma.user.deleteMany();
  });

  test("refuses a remote database without --yes, before connecting", async () => {
    const res = await migrate({ DATABASE_URL: "mongodb+srv://user:pass@cluster.invalid/adtell" });
    assert.equal(res.code, 1, res.stderr);
    assert.match(res.stderr, /not local; run again with --yes/);
  });

  test("an unknown option stops it before anything else", async () => {
    const res = await migrate(testDb(), ["--aply"]);
    assert.equal(res.code, 1, res.stderr);
    assert.match(res.stderr, /unknown option/);
  });

  test("a database it cannot reach fails with exit 1 and prints no part of the URL", async () => {
    const secret = "s3cret-pass";
    const res = await migrate({
      DATABASE_URL: `mongodb://admin:${secret}@localhost:1/adtell?serverSelectionTimeoutMS=500`,
    });
    assert.equal(res.code, 1, res.stderr);
    // Only the code: a driver message can carry the host, the user or a row's email
    assert.match(res.stderr, /^lowercase-emails: failed \(P\d{4}\)\n$/);
    assert.equal(res.stdout, "");
    for (const output of [res.stdout, res.stderr]) {
      assert.equal(output.includes(secret), false, output);
      assert.equal(output.includes("@"), false, output);
      assert.equal(output.includes("localhost"), false, output);
    }

    // With --apply it also warns that some rows may already be changed
    const applied = await migrate(
      { DATABASE_URL: `mongodb://admin:${secret}@localhost:1/adtell?serverSelectionTimeoutMS=500` },
      ["--apply"],
    );
    assert.equal(applied.code, 1, applied.stderr);
    assert.match(
      applied.stderr,
      /^lowercase-emails: failed \(P\d{4}\)\nlowercase-emails: some rows may already be changed; run the dry run again\n$/,
    );
  });

  test("dry run counts but writes nothing; apply lowercases; no email or id is printed", async () => {
    await createAccount(app, "Mixed@X.com", PASSWORD);
    await createAccount(app, "Other@X.COM", PASSWORD);
    await createAccount(app, "plain@x.com", PASSWORD);
    const before = await emails();

    // Operator and demo configured: the script says whether each is found, never which email
    const accounts = {
      PUBLIC_AD_OWNER_EMAILS: "Mixed@X.com,mixed@x.com",
      DEMO_ACCOUNT_EMAIL: "PLAIN@x.com",
    };
    const dry = await migrate({ ...testDb(), ...accounts });
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /3 users, 2 emails not in lower case/);
    assert.match(dry.stdout, /dry run: 2 would be lowercased/);
    assert.match(dry.stdout, /operator accounts found by exact email: 0 of 1/);
    assert.match(dry.stdout, /demo account found by exact email: 1 of 1/);
    assert.deepEqual(await emails(), before);

    const applied = await migrate({ ...testDb(), ...accounts }, ["--apply"]);
    assert.equal(applied.code, 0, applied.stderr);
    assert.match(applied.stdout, /lowercased 2, changed by someone else 0/);
    assert.match(applied.stdout, /operator accounts found by exact email: 1 of 1/);
    assert.deepEqual(await emails(), ["mixed@x.com", "other@x.com", "plain@x.com"]);

    const ids = (await app.prisma.user.findMany({ select: { id: true } })).map((u) => u.id);
    for (const output of [dry.stdout, dry.stderr, applied.stdout, applied.stderr]) {
      assert.equal(output.includes("@"), false, output);
      for (const id of ids) assert.equal(output.includes(id), false, output);
    }
  });

  test("accounts that would share an email are left alone and make it exit 2", async () => {
    await createAccount(app, "Dup@X.com", PASSWORD);
    await createAccount(app, "dup@x.com", PASSWORD);
    await createAccount(app, "DUP@x.COM", PASSWORD);
    await createAccount(app, "Pair@X.com", PASSWORD);
    await createAccount(app, "PAIR@x.com", PASSWORD);
    await createAccount(app, "Solo@X.com", PASSWORD);

    // No operator or demo email in this environment: it says so instead of printing 0 of 0
    const res = await migrate(testDb(), ["--apply"]);
    // Collisions outrank a missing account: exit 2, not 4
    const withGhost = await migrate({ ...testDb(), DEMO_ACCOUNT_EMAIL: "ghost@x.com" }, [
      "--apply",
    ]);
    assert.equal(withGhost.code, EXIT_COLLISIONS, withGhost.stderr);
    assert.equal(withGhost.stdout.includes("do not deploy"), false, withGhost.stdout);
    assert.equal(res.code, EXIT_COLLISIONS, res.stderr);
    assert.match(res.stdout, /2 emails that another account holds/);
    assert.match(res.stdout, /operator accounts: none configured in this environment, not checked/);
    assert.match(res.stdout, /demo account: none configured in this environment, not checked/);
    assert.equal(res.stdout.includes("of 0"), false, res.stdout);
    const left = ["DUP@x.COM", "Dup@X.com", "PAIR@x.com", "Pair@X.com", "dup@x.com"];
    assert.deepEqual(await emails(), [...left, "solo@x.com"].sort());
  });

  test("a registration between the read and the write counts as a collision", async () => {
    await createAccount(app, "Late@X.com", PASSWORD);
    const store = realStore();
    const racing: UserEmailStore = {
      listUsers: store.listUsers,
      setEmail: async (id, from, email) => {
        await createAccount(app, email, PASSWORD);
        return store.setEmail(id, from, email);
      },
    };

    const report = await lowercaseEmails(racing, true);
    assert.equal(report.collisions, 1);
    assert.equal(report.lowercased, 0);
    assert.equal(exitCodeFor(report), EXIT_COLLISIONS);
    assert.deepEqual(await emails(), ["Late@X.com", "late@x.com"]);
  });

  test("a row changed between the read and the write is not overwritten", async () => {
    await createAccount(app, "Moved@X.com", PASSWORD);
    const store = realStore();
    const racing: UserEmailStore = {
      listUsers: store.listUsers,
      setEmail: async (id, from, email) => {
        await app.prisma.user.update({ where: { id }, data: { email: "Renamed@X.com" } });
        return store.setEmail(id, from, email);
      },
    };

    const report = await lowercaseEmails(racing, true);
    assert.equal(report.changedMeanwhile, 1);
    assert.equal(report.lowercased, 0);
    assert.equal(exitCodeFor(report), EXIT_RUN_AGAIN);
    assert.deepEqual(await emails(), ["Renamed@X.com"]);
  });

  test("an error is reported by its code only, from code or errorCode", () => {
    const message = "connect to mongodb://admin:pass@host failed for victim@x.com";
    assert.equal(errorCode(Object.assign(new Error(message), { code: "P2010" })), "P2010");
    // Prisma start-up errors carry errorCode, not code
    assert.equal(errorCode(Object.assign(new Error(message), { errorCode: "P1001" })), "P1001");
    assert.equal(errorCode(Object.assign(new Error(message), { code: 11000 })), "unexpected error");
    assert.equal(errorCode(Object.assign(new Error(message), { code: "" })), "unexpected error");
    // code is not a string, errorCode is: the second key is used
    assert.equal(
      errorCode(Object.assign(new Error(message), { code: 11000, errorCode: "P1001" })),
      "P1001",
    );
    // A string that is not code-shaped could be a message, so it is never printed
    assert.equal(
      errorCode(Object.assign(new Error(message), { code: message })),
      "unexpected error",
    );
    assert.equal(
      errorCode(Object.assign(new Error(message), { errorCode: "" })),
      "unexpected error",
    );
    assert.equal(errorCode(message), "unexpected error");
    assert.equal(errorCode(null), "unexpected error");
  });

  test("after --apply a configured account that is not found makes it exit 4", async () => {
    await createAccount(app, "Owner@X.com", PASSWORD);
    const accounts = { PUBLIC_AD_OWNER_EMAILS: "owner@x.com", DEMO_ACCOUNT_EMAIL: "ghost@x.com" };

    // A dry run only reports it: the owner row is found once --apply lowercases it
    const dry = await migrate({ ...testDb(), ...accounts });
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /operator accounts found by exact email: 0 of 1/);
    assert.match(dry.stdout, /a dry run does not fail on missing accounts/);

    const applied = await migrate({ ...testDb(), ...accounts }, ["--apply"]);
    assert.equal(applied.code, EXIT_ACCOUNTS_MISSING, applied.stderr);
    assert.match(applied.stdout, /operator accounts found by exact email: 1 of 1/);
    assert.match(applied.stdout, /demo account found by exact email: 0 of 1/);
    assert.match(applied.stdout, /do not deploy until it is/);
    assert.equal(applied.stdout.includes("@"), false, applied.stdout);
  });
});
