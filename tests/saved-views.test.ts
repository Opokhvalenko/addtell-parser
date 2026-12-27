import assert from "node:assert/strict";
import { after, before, beforeEach, describe, mock, test } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { DEMO_RESTORE_TIMEOUT_MS } from "../src/modules/adserver/demo-ads.js";
import {
  DEMO_SAVED_VIEWS,
  restoreDemoSavedViewsUnlocked,
} from "../src/modules/saved-views/demo.js";
import {
  ensureSavedViewIndex,
  SAVED_VIEW_UNIQUE_INDEX,
} from "../src/modules/saved-views/index-spec.js";
import { NAME_MESSAGES } from "../src/modules/saved-views/name.js";
import { NAME_TAKEN } from "../src/modules/saved-views/service.js";
import {
  closeTestApp,
  createAccount,
  createTestApp,
  createTestAppWithEnv,
  HOUR_MS,
  signInAs,
  stubQuery,
} from "./setup.js";

const BASE = "/api/analytics/saved-views";
const A = "views-a@example.com";
const B = "views-b@example.com";
const UNKNOWN_ID = "0123456789abcdef01234567";
const VIEW_FIELDS = ["createdAt", "groupBy", "id", "metrics", "name", "updatedAt"];

type View = {
  id: string;
  name: string;
  groupBy: string[];
  metrics: string[];
  createdAt: string;
  updatedAt: string;
};

type Method = "GET" | "POST" | "PUT" | "DELETE";

function call(
  app: FastifyInstance,
  method: Method,
  cookie: string | undefined,
  url = BASE,
  payload?: unknown,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method,
    url,
    headers: cookie ? { cookie } : {},
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

/** The error handler puts the message in `error`. */
const errorOf = (res: LightMyRequestResponse): string => (res.json() as { error: string }).error;

const slice = (name: unknown, groupBy: unknown = ["day"], metrics: unknown = ["count"]) => ({
  name,
  groupBy,
  metrics,
});

async function list(app: FastifyInstance, cookie: string): Promise<View[]> {
  const res = await call(app, "GET", cookie);
  assert.equal(res.statusCode, 200, res.body);
  return (res.json() as { items: View[] }).items;
}

async function create(app: FastifyInstance, cookie: string, body: unknown): Promise<View> {
  const res = await call(app, "POST", cookie, BASE, body);
  assert.equal(res.statusCode, 201, res.body);
  return res.json() as View;
}

async function listIndex(app: FastifyInstance) {
  const res = (await app.prisma.$runCommandRaw({ listIndexes: "SavedView" })) as {
    cursor: { firstBatch: { name: string; unique?: boolean; key: Record<string, number> }[] };
  };
  return res.cursor.firstBatch.find((index) => index.name === SAVED_VIEW_UNIQUE_INDEX.name);
}

async function dropIndex(app: FastifyInstance): Promise<void> {
  await app.prisma.$runCommandRaw({
    dropIndexes: "SavedView",
    index: SAVED_VIEW_UNIQUE_INDEX.name,
  });
}

const silentLog = () => ({ info: mock.fn(), error: mock.fn() });

/**
 * The next `count` answers `stale` once (as a parallel save that passed the check before
 * another row went in), then the real query again. Returns the restore function.
 */
function staleCountOnce(app: FastifyInstance, stale: number): () => void {
  const delegate = app.prisma.savedView;
  const real = delegate.count.bind(delegate);
  let used = false;
  return stubQuery(delegate, "count", (...args: unknown[]) => {
    if (used) return real(...(args as Parameters<typeof real>));
    used = true;
    return Promise.resolve(stale);
  });
}

/** `count` answers for real once (the check before the save), then fails. Returns the restore. */
function countFailsAfterSave(app: FastifyInstance): () => void {
  const delegate = app.prisma.savedView;
  const real = delegate.count.bind(delegate);
  let calls = 0;
  return stubQuery(delegate, "count", (...args: unknown[]) => {
    calls += 1;
    if (calls === 1) return real(...(args as Parameters<typeof real>));
    return Promise.reject(new Error("database went away"));
  });
}

async function resetDb(app: FastifyInstance): Promise<void> {
  await app.prisma.savedView.deleteMany();
  await app.prisma.refreshToken.deleteMany();
  await app.prisma.user.deleteMany();
}

describe("saved views", () => {
  let app: FastifyInstance;
  let a = "";
  let b = "";

  // One sign-in per user for the suite: sign-ins per email are rate limited
  before(async () => {
    app = await createTestApp();
    await resetDb(app);
    a = await signInAs(app, A);
    b = await signInAs(app, B);
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.savedView.deleteMany();
  });

  describe("unique index", () => {
    test("is created at startup with Prisma's name, keys and options", async () => {
      const index = await listIndex(app);
      assert.ok(index, "index exists");
      assert.equal(index.unique, true);
      assert.deepEqual(index.key, { userId: 1, nameKey: 1 });
      assert.deepEqual(Object.keys(index.key), ["userId", "nameKey"]);
    });

    test("a second start with the index in place: ready again, no error", async () => {
      const log = silentLog();
      assert.equal(await ensureSavedViewIndex(app.prisma, log), true);
      assert.equal(log.error.mock.callCount(), 0);
      assert.equal(log.info.mock.callCount(), 1);
      assert.ok(await listIndex(app));
    });

    test("an index of that name with other options: error logged, nothing thrown", async () => {
      await dropIndex(app);
      await app.prisma.$runCommandRaw({
        createIndexes: "SavedView",
        indexes: [{ key: { userId: 1, nameKey: 1 }, name: SAVED_VIEW_UNIQUE_INDEX.name }],
      });
      const log = silentLog();
      try {
        assert.equal(await ensureSavedViewIndex(app.prisma, log), false);
        assert.equal(log.error.mock.callCount(), 1);
        assert.equal(log.info.mock.callCount(), 0);
      } finally {
        await dropIndex(app);
        assert.equal(await ensureSavedViewIndex(app.prisma, silentLog()), true);
      }
    });

    test("a client that fails: error logged, false", async () => {
      const log = silentLog();
      const failing = {
        $runCommandRaw: () => Promise.reject(new Error("not authorized")),
      };
      assert.equal(await ensureSavedViewIndex(failing, log), false);
      assert.equal(log.error.mock.callCount(), 1);
    });
  });

  describe("auth", () => {
    test("a guest gets 401 on each route", async () => {
      const url = `${BASE}/${UNKNOWN_ID}`;
      const results = await Promise.all([
        call(app, "GET", undefined),
        call(app, "POST", undefined, BASE, slice("x")),
        call(app, "PUT", undefined, url, slice("x")),
        call(app, "DELETE", undefined, url),
      ]);
      assert.deepEqual(
        results.map((res) => res.statusCode),
        [401, 401, 401, 401],
      );
      assert.equal(await app.prisma.savedView.count(), 0);
    });
  });

  describe("list", () => {
    test("empty: { items: [] }", async () => {
      const res = await call(app, "GET", a);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { items: [] });
    });

    test("oldest first; the same createdAt is ordered by id", async () => {
      const user = await app.prisma.user.findUniqueOrThrow({ where: { email: A } });
      const at = new Date("2026-03-01T10:00:00.000Z");
      const earlier = new Date("2026-02-01T10:00:00.000Z");
      // Names sort opposite to ids: the {userId, nameKey} index must not hide a missing id tie-break.
      const rows = [
        { id: "aaaaaaaaaaaaaaaaaaaaaa03", name: "Tie a", createdAt: at },
        { id: "aaaaaaaaaaaaaaaaaaaaaa01", name: "Tie c", createdAt: at },
        { id: "aaaaaaaaaaaaaaaaaaaaaa09", name: "Earliest", createdAt: earlier },
        { id: "aaaaaaaaaaaaaaaaaaaaaa02", name: "Tie b", createdAt: at },
      ];
      for (const row of rows) {
        await app.prisma.savedView.create({
          data: {
            ...row,
            userId: user.id,
            nameKey: row.name.toLowerCase(),
            groupBy: ["day"],
            metrics: [],
          },
        });
      }
      const names = (await list(app, a)).map((view) => view.name);
      assert.deepEqual(names, ["Earliest", "Tie c", "Tie b", "Tie a"]);
    });
  });

  describe("create", () => {
    test("201 with exactly the six fields; listed; order of keys kept", async () => {
      const res = await call(
        app,
        "POST",
        a,
        BASE,
        slice("Wins by adapter", ["adapter", "day"], ["cpmAvg", "wins"]),
      );
      assert.equal(res.statusCode, 201, res.body);
      const view = res.json() as View;
      assert.deepEqual(Object.keys(view).sort(), VIEW_FIELDS);
      assert.deepEqual(view.groupBy, ["adapter", "day"]);
      assert.deepEqual(view.metrics, ["cpmAvg", "wins"]);
      assert.ok(!Number.isNaN(Date.parse(view.createdAt)));
      assert.deepEqual(await list(app, a), [view]);
    });

    test("no metrics, all three group keys: 201", async () => {
      const view = await create(app, a, slice("🚀 Launch", ["day", "event", "adapter"], []));
      assert.deepEqual(view.metrics, []);
      assert.equal(view.name, "🚀 Launch");
    });

    test("Cyrillic is kept; a combining accent is stored composed (NFC)", async () => {
      assert.equal((await create(app, a, slice("Подія × день"))).name, "Подія × день");
      const cafe = await create(app, a, slice("Café"));
      assert.equal(cafe.name, "Café");
      const res = await call(app, "POST", a, BASE, slice("CAFÉ"));
      assert.equal(res.statusCode, 409, "composed and decomposed spellings are one name");
    });

    test("length: 60 code points ok, 61 not; counted after trim and after NFC", async () => {
      await create(app, a, slice("x".repeat(60)));
      await create(app, a, slice(`  ${"y".repeat(60)}  `));
      await create(app, a, slice("😀".repeat(60)));
      for (const name of ["z".repeat(61), "क़".repeat(60)]) {
        const res = await call(app, "POST", a, BASE, slice(name));
        assert.equal(res.statusCode, 400, name);
        assert.equal(errorOf(res), NAME_MESSAGES.length);
      }
    });

    test("İ: the stored key is the lower-cased NFC name", async () => {
      const name = `İ${"x".repeat(59)}`;
      const view = await create(app, a, slice(name));
      const row = await app.prisma.savedView.findUniqueOrThrow({ where: { id: view.id } });
      assert.equal(row.nameKey, name.toLowerCase().normalize("NFC"));
      assert.equal(row.name, name);
    });

    test("nothing visible → 400", async () => {
      for (const name of ["", "   ", "　"]) {
        const res = await call(app, "POST", a, BASE, slice(name));
        assert.equal(res.statusCode, 400, JSON.stringify(name));
        assert.equal(errorOf(res), NAME_MESSAGES.blank);
      }
    });

    test("control, format and separator characters → 400", async () => {
      const names = ["​", "a\u0000b", "a\u007fb", "a\u0085b", "a‮b", "a b", "a\nb"];
      for (const name of names) {
        const res = await call(app, "POST", a, BASE, slice(name));
        assert.equal(res.statusCode, 400, JSON.stringify(name));
        assert.equal(errorOf(res), NAME_MESSAGES.forbidden);
      }
      assert.equal(await app.prisma.savedView.count(), 0);
    });

    test("a lone surrogate half or a private-use character → 400, nothing stored", async () => {
      for (const name of ["a\ud800b", "\udc00 view", "ab"]) {
        const res = await call(app, "POST", a, BASE, slice(name));
        assert.equal(res.statusCode, 400, JSON.stringify(name));
        assert.equal(errorOf(res), NAME_MESSAGES.forbidden);
      }
      assert.equal(await app.prisma.savedView.count(), 0);
    });

    test("blank fillers that draw nothing (Hangul filler, braille blank) → 400", async () => {
      for (const name of ["\u3164", "a\u2800b", "\uffa0x"]) {
        const res = await call(app, "POST", a, BASE, slice(name));
        assert.equal(res.statusCode, 400, JSON.stringify(name));
        assert.equal(errorOf(res), NAME_MESSAGES.forbidden);
      }
      assert.equal(await app.prisma.savedView.count(), 0);
    });

    test("a no-break space and a plain space make one name; the name is stored as typed", async () => {
      const first = await create(app, a, slice("Daily\u00a0wins"));
      assert.equal(first.name, "Daily\u00a0wins");
      const clash = await call(app, "POST", a, BASE, slice("daily wins"));
      assert.equal(clash.statusCode, 409);
      assert.equal(errorOf(clash), NAME_TAKEN);
    });

    test("over the schema guard (201 characters) → 400", async () => {
      const res = await call(app, "POST", a, BASE, slice("w".repeat(201)));
      assert.equal(res.statusCode, 400);
    });

    test("bad group and metric lists → 400", async () => {
      const bodies = [
        slice("g", []),
        slice("g", ["day", "day"]),
        slice("g", ["minute"]),
        slice("g", {}),
        slice("g", ["day"], ["sum"]),
        slice("g", ["day"], ["count", "count"]),
        { name: "g", groupBy: ["day"] },
        { groupBy: ["day"], metrics: [] },
      ];
      for (const body of bodies) {
        const res = await call(app, "POST", a, BASE, body);
        assert.equal(res.statusCode, 400, JSON.stringify(body));
      }
      assert.equal(await app.prisma.savedView.count(), 0);
    });

    test("the stats slices hour, creativeId and cpm are saved like the others", async () => {
      const view = await create(
        app,
        a,
        slice("New slices", ["hour", "creativeId", "cpm"], ["bids"]),
      );
      assert.deepEqual([view.groupBy, view.metrics], [["hour", "creativeId", "cpm"], ["bids"]]);
    });

    test("a single key as text is coerced to a list (Fastify's default)", async () => {
      const view = await create(app, a, slice("Coerced", "day"));
      assert.deepEqual(view.groupBy, ["day"]);
    });

    test("a userId in the body is ignored: the view belongs to the signed-in user", async () => {
      const userB = await app.prisma.user.findUniqueOrThrow({ where: { email: B } });
      const view = await create(app, a, { ...slice("Mine"), userId: userB.id, nameKey: "zzz" });
      const row = await app.prisma.savedView.findUniqueOrThrow({ where: { id: view.id } });
      const userA = await app.prisma.user.findUniqueOrThrow({ where: { email: A } });
      assert.equal(row.userId, userA.id);
      assert.equal(row.nameKey, "mine");
      assert.deepEqual(await list(app, b), []);
    });

    test("one name per user, case ignored; another user may use it; free again after delete", async () => {
      const first = await create(app, a, slice("Daily"));
      const clash = await call(app, "POST", a, BASE, slice("  DAILY "));
      assert.equal(clash.statusCode, 409);
      assert.equal(errorOf(clash), NAME_TAKEN);
      await create(app, b, slice("Daily"));
      assert.equal((await call(app, "DELETE", a, `${BASE}/${first.id}`)).statusCode, 204);
      await create(app, a, slice("daily"));
    });

    test("without the index the name check alone stops a second save", async () => {
      await dropIndex(app);
      try {
        await create(app, a, slice("Twice"));
        const res = await call(app, "POST", a, BASE, slice("twice"));
        assert.equal(res.statusCode, 409);
        assert.equal(await app.prisma.savedView.count(), 1);
      } finally {
        await app.prisma.savedView.deleteMany();
        assert.equal(await ensureSavedViewIndex(app.prisma, silentLog()), true);
      }
    });

    test("two parallel saves of one name: one 201, one 409, one row", async () => {
      const results = await Promise.all([
        call(app, "POST", a, BASE, slice("Race")),
        call(app, "POST", a, BASE, slice("RACE")),
      ]);
      assert.deepEqual(results.map((res) => res.statusCode).sort(), [201, 409]);
      assert.equal(await app.prisma.savedView.count(), 1);
    });
  });

  describe("update", () => {
    test("200 full replace; createdAt kept, updatedAt moves", async () => {
      const view = await create(app, a, slice("Before"));
      const old = new Date("2026-01-02T03:04:05.000Z");
      await app.prisma.savedView.update({ where: { id: view.id }, data: { updatedAt: old } });
      const res = await call(
        app,
        "PUT",
        a,
        `${BASE}/${view.id}`,
        slice("After", ["event"], ["wins"]),
      );
      assert.equal(res.statusCode, 200, res.body);
      const updated = res.json() as View;
      assert.deepEqual(Object.keys(updated).sort(), VIEW_FIELDS);
      assert.equal(updated.name, "After");
      assert.deepEqual(updated.groupBy, ["event"]);
      assert.deepEqual(updated.metrics, ["wins"]);
      assert.equal(updated.createdAt, view.createdAt);
      assert.ok(Date.parse(updated.updatedAt) > old.getTime());
      const row = await app.prisma.savedView.findUniqueOrThrow({ where: { id: view.id } });
      assert.equal(row.nameKey, "after");
    });

    test("rename onto another own name → 409; a case-only rename of itself → 200", async () => {
      const daily = await create(app, a, slice("Daily"));
      await create(app, a, slice("Weekly"));
      const clash = await call(app, "PUT", a, `${BASE}/${daily.id}`, slice("weekly"));
      assert.equal(clash.statusCode, 409);
      assert.equal(errorOf(clash), NAME_TAKEN);
      const res = await call(app, "PUT", a, `${BASE}/${daily.id}`, slice("DAILY"));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal((res.json() as View).name, "DAILY");
    });

    test("bad name or list → 400, view unchanged", async () => {
      const view = await create(app, a, slice("Keep"));
      for (const body of [slice("a‮b"), slice("Keep", ["minute"])]) {
        const res = await call(app, "PUT", a, `${BASE}/${view.id}`, body);
        assert.equal(res.statusCode, 400);
      }
      assert.deepEqual(await list(app, a), [view]);
    });

    test("a save and a rename onto the same new name at once: one wins, the other 409", async () => {
      const view = await create(app, a, slice("Old"));
      const results = await Promise.all([
        call(app, "POST", a, BASE, slice("New")),
        call(app, "PUT", a, `${BASE}/${view.id}`, slice("NEW")),
      ]);
      const codes = results.map((res) => res.statusCode);
      assert.equal(codes.filter((code) => code === 409).length, 1, codes.join());
      assert.ok(codes.includes(201) || codes.includes(200), codes.join());
      const keys = (await app.prisma.savedView.findMany()).map((row) => row.nameKey);
      assert.equal(keys.filter((key) => key === "new").length, 1);
    });
  });

  describe("ownership and ids", () => {
    test("user B sees none of A's views and cannot change or delete them", async () => {
      const view = await create(app, a, slice("Private"));
      assert.deepEqual(await list(app, b), []);
      const put = await call(app, "PUT", b, `${BASE}/${view.id}`, slice("Stolen"));
      const del = await call(app, "DELETE", b, `${BASE}/${view.id}`);
      assert.equal(put.statusCode, 404);
      assert.equal(del.statusCode, 404);
      assert.deepEqual(await list(app, a), [view]);
    });

    test("a malformed id and an unknown id get the same 404", async () => {
      const bodies = new Set<string>();
      for (const id of ["abc", UNKNOWN_ID]) {
        const put = await call(app, "PUT", a, `${BASE}/${id}`, slice("x"));
        const del = await call(app, "DELETE", a, `${BASE}/${id}`);
        assert.equal(put.statusCode, 404);
        assert.equal(del.statusCode, 404);
        bodies.add(put.body).add(del.body);
      }
      assert.equal(bodies.size, 1);
    });

    test("an id longer than 64 characters → 400 on delete, as documented", async () => {
      const res = await call(app, "DELETE", a, `${BASE}/${"a".repeat(65)}`);
      assert.equal(res.statusCode, 400, res.body);
      assert.deepEqual(Object.keys(res.json()).sort(), ["error", "statusCode"]);
    });

    test("delete → 204, again → 404", async () => {
      const view = await create(app, a, slice("Gone"));
      const first = await call(app, "DELETE", a, `${BASE}/${view.id}`);
      assert.equal(first.statusCode, 204);
      assert.equal(first.body, "");
      assert.equal((await call(app, "DELETE", a, `${BASE}/${view.id}`)).statusCode, 404);
      assert.deepEqual(await list(app, a), []);
    });
  });
});

describe("saved views: limits", () => {
  const CAP = 3;

  test("cap: the 4th view of a regular account → 409 with the limit message", async () => {
    const capped = await createTestAppWithEnv({ MAX_SAVED_VIEWS_PER_USER: String(CAP) });
    try {
      await resetDb(capped);
      const cookie = await signInAs(capped, A);
      for (let i = 0; i < CAP; i += 1) await create(capped, cookie, slice(`View ${i}`));
      const res = await call(capped, "POST", cookie, BASE, slice("One more"));
      assert.equal(res.statusCode, 409);
      assert.match(errorOf(res), /^Limit reached: at most 3 /);
      assert.equal(await capped.prisma.savedView.count(), CAP);

      // A change is not a new view: at the cap it neither counts nor evicts
      const [first] = await list(capped, cookie);
      assert.ok(first);
      const put = await call(capped, "PUT", cookie, `${BASE}/${first.id}`, slice("Changed"));
      assert.equal(put.statusCode, 200);
      assert.equal(await capped.prisma.savedView.count(), CAP);
    } finally {
      await closeTestApp(capped);
    }
  });

  test("a save that passed a stale count at the cap removes itself: 409, still 3 views", async () => {
    const capped = await createTestAppWithEnv({ MAX_SAVED_VIEWS_PER_USER: String(CAP) });
    try {
      await resetDb(capped);
      const cookie = await signInAs(capped, A);
      for (let i = 0; i < CAP; i += 1) await create(capped, cookie, slice(`View ${i}`));
      const restore = staleCountOnce(capped, CAP - 1);
      let res: LightMyRequestResponse;
      try {
        res = await call(capped, "POST", cookie, BASE, slice("Late"));
      } finally {
        restore();
      }
      assert.equal(res.statusCode, 409);
      assert.match(errorOf(res), /^Limit reached: at most 3 /);
      const names = (await list(capped, cookie)).map((view) => view.name);
      assert.deepEqual(names, ["View 0", "View 1", "View 2"]);
    } finally {
      await closeTestApp(capped);
    }
  });

  test("the check after the save fails: 500 and the row is removed, not left past the cap", async () => {
    const capped = await createTestAppWithEnv({ MAX_SAVED_VIEWS_PER_USER: String(CAP) });
    try {
      await resetDb(capped);
      const cookie = await signInAs(capped, A);
      const restore = countFailsAfterSave(capped);
      let res: LightMyRequestResponse;
      try {
        res = await call(capped, "POST", cookie, BASE, slice("Unchecked"));
      } finally {
        restore();
      }
      assert.equal(res.statusCode, 500);
      assert.equal(await capped.prisma.savedView.count(), 0);
    } finally {
      await closeTestApp(capped);
    }
  });

  const CLEANUP_WARNING = "saved views: could not confirm the removal of a view past the cap";

  /** One save with `count` bent by `bendCount` and every `deleteMany` failing; all restored after. */
  async function saveWithFailingCleanup(
    capped: FastifyInstance,
    cookie: string,
    bendCount: (app: FastifyInstance) => () => void,
  ): Promise<{ res: LightMyRequestResponse; warnings: unknown[] }> {
    const warn = mock.method(capped.log, "warn");
    let restoreCount = () => {};
    let restoreDelete = () => {};
    try {
      restoreCount = bendCount(capped);
      restoreDelete = stubQuery(capped.prisma.savedView, "deleteMany", () =>
        Promise.reject(new Error("still down")),
      );
      const res = await call(capped, "POST", cookie, BASE, slice("Unchecked"));
      return { res, warnings: warn.mock.calls.map((c) => c.arguments[1]) };
    } finally {
      restoreDelete();
      restoreCount();
      warn.mock.restore();
    }
  }

  test("the check and the clean-up both fail: the check's 500 wins, a warning is logged", async () => {
    const capped = await createTestAppWithEnv({ MAX_SAVED_VIEWS_PER_USER: String(CAP) });
    try {
      await resetDb(capped);
      const cookie = await signInAs(capped, A);
      const { res, warnings } = await saveWithFailingCleanup(capped, cookie, countFailsAfterSave);
      assert.equal(res.statusCode, 500);
      assert.ok(warnings.includes(CLEANUP_WARNING), String(warnings));
      assert.equal(await capped.prisma.savedView.count(), 1, "best effort: the row stays");
    } finally {
      await closeTestApp(capped);
    }
  });

  test("over the cap and the clean-up fails: still 409, a warning, the row stays (cap + 1)", async () => {
    const capped = await createTestAppWithEnv({ MAX_SAVED_VIEWS_PER_USER: String(CAP) });
    try {
      await resetDb(capped);
      const cookie = await signInAs(capped, A);
      for (let i = 0; i < CAP; i += 1) await create(capped, cookie, slice(`View ${i}`));
      const { res, warnings } = await saveWithFailingCleanup(capped, cookie, (app) =>
        staleCountOnce(app, CAP - 1),
      );
      assert.equal(res.statusCode, 409);
      assert.match(errorOf(res), /^Limit reached: at most 3 /);
      assert.ok(warnings.includes(CLEANUP_WARNING), String(warnings));
      assert.equal(await capped.prisma.savedView.count(), CAP + 1);
      // The next save is refused at the cap; nothing more goes in
      assert.equal((await call(capped, "POST", cookie, BASE, slice("Next"))).statusCode, 409);
      assert.equal(await capped.prisma.savedView.count(), CAP + 1);
    } finally {
      await closeTestApp(capped);
    }
  });

  test("parallel saves past the cap: the cap holds; every 201 is stored, every 409 left nothing", async () => {
    const capped = await createTestAppWithEnv({ MAX_SAVED_VIEWS_PER_USER: String(CAP) });
    try {
      await resetDb(capped);
      const cookie = await signInAs(capped, A);
      await create(capped, cookie, slice("Existing"));
      const results = await Promise.all(
        Array.from({ length: 7 }, (_, i) => call(capped, "POST", cookie, BASE, slice(`Rush ${i}`))),
      );
      const created = results.filter((res) => res.statusCode === 201);
      const refused = results.filter((res) => res.statusCode === 409);
      assert.equal(created.length + refused.length, results.length);
      for (const res of refused) assert.match(errorOf(res), /^Limit reached: at most 3 /);
      const left = await list(capped, cookie);
      assert.ok(left.length <= CAP, `${left.length} views`);
      const createdIds = created.map((res) => (res.json() as View).id).sort();
      assert.deepEqual(
        left
          .filter((view) => view.name !== "Existing")
          .map((view) => view.id)
          .sort(),
        createdIds,
        "every 201 is a stored view and every 409 left nothing behind",
      );
    } finally {
      await closeTestApp(capped);
    }
  });

  test("a demo account whose cap holds only the samples: a save → 409, samples kept", async () => {
    const demoEmail = "views-demo-full@example.com";
    const full = await createTestAppWithEnv({
      DEMO_ACCOUNT_EMAIL: demoEmail,
      MAX_SAVED_VIEWS_PER_USER: "2",
    });
    try {
      await resetDb(full);
      await createAccount(full, demoEmail, "private-demo-password");
      const login = await full.inject({ method: "POST", url: "/api/auth/demo", payload: {} });
      assert.equal(login.statusCode, 200, login.body);
      const cookie = `token=${login.cookies.find((c) => c.name === "token")?.value ?? ""}`;
      const res = await call(full, "POST", cookie, BASE, slice("Visitor"));
      assert.equal(res.statusCode, 409);
      assert.match(errorOf(res), /^Limit reached: at most 2 /);
      // Past a stale count there is no visitor view to evict either: the save removes itself
      const restore = staleCountOnce(full, 1);
      let late: LightMyRequestResponse;
      try {
        late = await call(full, "POST", cookie, BASE, slice("Late"));
      } finally {
        restore();
      }
      assert.equal(late.statusCode, 409);
      assert.match(errorOf(late), /^Limit reached: at most 2 /);
      const names = (await list(full, cookie)).map((view) => view.name);
      assert.deepEqual(names.sort(), DEMO_SAVED_VIEWS.map((view) => view.name).sort());
    } finally {
      await closeTestApp(full);
    }
  });

  test("a cap below the 2 demo samples is a config error", async () => {
    await assert.rejects(createTestAppWithEnv({ MAX_SAVED_VIEWS_PER_USER: "1" }));
  });

  test("each write route: the 4th call in a minute → 429; reads are not limited by it", async () => {
    const limited = await createTestAppWithEnv({ AD_CREATE_RATE_LIMIT_MAX: String(CAP) });
    try {
      await resetDb(limited);
      const cookie = await signInAs(limited, A);
      const views: View[] = [];
      for (let i = 0; i < CAP; i += 1) views.push(await create(limited, cookie, slice(`P${i}`)));
      assert.equal((await call(limited, "POST", cookie, BASE, slice("P-extra"))).statusCode, 429);

      const first = views[0];
      assert.ok(first);
      const put = () => call(limited, "PUT", cookie, `${BASE}/${first.id}`, slice("Renamed"));
      for (let i = 0; i < CAP; i += 1) assert.equal((await put()).statusCode, 200);
      assert.equal((await put()).statusCode, 429);

      const del = (id: string) => call(limited, "DELETE", cookie, `${BASE}/${id}`);
      for (const view of views) assert.equal((await del(view.id)).statusCode, 204);
      assert.equal((await del(UNKNOWN_ID)).statusCode, 429);

      assert.equal((await call(limited, "GET", cookie)).statusCode, 200);
    } finally {
      await closeTestApp(limited);
    }
  });
});

describe("saved views: demo account", () => {
  const DEMO_EMAIL = "views-demo@example.com";
  const DEMO_CAP = 5;
  const SAMPLE_NAMES = DEMO_SAVED_VIEWS.map((view) => view.name);
  let app: FastifyInstance;
  let demoId = "";

  const demoLogin = () => app.inject({ method: "POST", url: "/api/auth/demo", payload: {} });

  async function signInDemo(): Promise<string> {
    const res = await demoLogin();
    assert.equal(res.statusCode, 200, res.body);
    return `token=${res.cookies.find((c) => c.name === "token")?.value ?? ""}`;
  }

  const names = async (): Promise<string[]> =>
    (
      await app.prisma.savedView.findMany({
        where: { userId: demoId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      })
    ).map((view) => view.name);

  async function visitorView(name: string, ageMs: number): Promise<void> {
    await app.prisma.savedView.create({
      data: {
        userId: demoId,
        name,
        nameKey: name.toLowerCase(),
        groupBy: ["event"],
        metrics: [],
        updatedAt: new Date(Date.now() - ageMs),
      },
    });
  }

  before(async () => {
    app = await createTestAppWithEnv({
      DEMO_ACCOUNT_EMAIL: DEMO_EMAIL,
      MAX_SAVED_VIEWS_PER_USER: String(DEMO_CAP),
    });
  });
  after(async () => {
    await closeTestApp(app);
  });
  beforeEach(async () => {
    await app.prisma.lineItem.deleteMany();
    await app.prisma.creative.deleteMany();
    await resetDb(app);
    await createAccount(app, DEMO_EMAIL, "private-demo-password");
    demoId = (await app.prisma.user.findUniqueOrThrow({ where: { email: DEMO_EMAIL } })).id;
  });

  test("an empty demo account gets the 2 samples at sign-in, listed in order", async () => {
    const cookie = await signInDemo();
    const items = await list(app, cookie);
    assert.deepEqual(
      items.map((view) => [view.name, view.groupBy, view.metrics]),
      DEMO_SAVED_VIEWS.map((view) => [view.name, view.groupBy, view.metrics]),
    );
  });

  test("an intact set writes nothing: same ids and dates", async () => {
    const cookie = await signInDemo();
    const before = await list(app, cookie);
    await signInDemo();
    assert.deepEqual(await list(app, cookie), before);
  });

  test("a deleted sample comes back; a changed one is reset", async () => {
    const cookie = await signInDemo();
    const [daily, wins] = await list(app, cookie);
    assert.ok(daily && wins);
    assert.equal((await call(app, "DELETE", cookie, `${BASE}/${daily.id}`)).statusCode, 204);
    const put = await call(
      app,
      "PUT",
      cookie,
      `${BASE}/${wins.id}`,
      slice("wins BY adapter", ["event"], []),
    );
    assert.equal(put.statusCode, 200);
    await signInDemo();
    const items = await list(app, cookie);
    assert.deepEqual(items.map((view) => view.name).sort(), [...SAMPLE_NAMES].sort());
    const reset = items.find((view) => view.id === wins.id);
    assert.deepEqual(reset?.groupBy, ["adapter"]);
    assert.deepEqual(reset?.metrics, ["wins", "cpmAvg"]);
    assert.equal(reset?.name, "Wins by adapter");
  });

  test("a visitor view renamed onto a sample's name becomes that sample", async () => {
    const cookie = await signInDemo();
    const [daily] = await list(app, cookie);
    assert.ok(daily);
    await call(app, "DELETE", cookie, `${BASE}/${daily.id}`);
    await create(app, cookie, slice("DAILY AUCTIONS", ["event"], []));
    await signInDemo();
    const items = await list(app, cookie);
    assert.equal(items.length, 2);
    const sample = items.find((view) => view.name === "Daily auctions");
    assert.deepEqual(sample?.groupBy, ["day"]);
    assert.deepEqual(sample?.metrics, ["count"]);
  });

  test("a visitor rename onto a sample's name while it exists → 409, both kept", async () => {
    const cookie = await signInDemo();
    const visitor = await create(app, cookie, slice("Mine"));
    const res = await call(app, "PUT", cookie, `${BASE}/${visitor.id}`, slice("wins BY adapter"));
    assert.equal(res.statusCode, 409);
    assert.equal(errorOf(res), NAME_TAKEN);
    assert.deepEqual((await names()).sort(), ["Mine", ...SAMPLE_NAMES].sort());
  });

  test("visitor views: 1 h old stay, 3 h old are removed", async () => {
    await visitorView("Fresh", HOUR_MS);
    await visitorView("Stale", 3 * HOUR_MS);
    await signInDemo();
    assert.deepEqual((await names()).sort(), ["Fresh", ...SAMPLE_NAMES].sort());
  });

  test("too many visitor views: the oldest go, the samples fit under the cap", async () => {
    for (let i = 0; i < 6; i += 1) await visitorView(`Visitor ${i}`, (10 - i) * 60_000);
    await signInDemo();
    const left = await names();
    assert.equal(left.length, DEMO_CAP);
    for (const name of SAMPLE_NAMES) assert.ok(left.includes(name), name);
    assert.deepEqual(left.filter((name) => name.startsWith("Visitor")).sort(), [
      "Visitor 3",
      "Visitor 4",
      "Visitor 5",
    ]);
  });

  test("at the cap a demo save evicts the oldest visitor view, never a sample", async () => {
    const cookie = await signInDemo();
    for (const name of ["V1", "V2", "V3"]) await create(app, cookie, slice(name));
    await create(app, cookie, slice("V4"));
    const left = await names();
    assert.equal(left.length, DEMO_CAP);
    assert.ok(!left.includes("V1"));
    for (const name of [...SAMPLE_NAMES, "V2", "V3", "V4"]) assert.ok(left.includes(name), name);
  });

  test("a demo save that passed a stale count goes past the cap: a visitor view goes, 201", async () => {
    const cookie = await signInDemo();
    for (const name of ["V1", "V2", "V3"]) await create(app, cookie, slice(name));
    const restore = staleCountOnce(app, DEMO_CAP - 1);
    let res: LightMyRequestResponse;
    try {
      res = await call(app, "POST", cookie, BASE, slice("Late"));
    } finally {
      restore();
    }
    assert.equal(res.statusCode, 201, res.body);
    const left = await names();
    assert.equal(left.length, DEMO_CAP);
    assert.ok(!left.includes("V1"));
    for (const name of [...SAMPLE_NAMES, "V2", "V3", "Late"]) assert.ok(left.includes(name), name);
  });

  test("parallel demo saves past the visitor slots: all 201, the cap holds, samples kept", async () => {
    const cookie = await signInDemo();
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => call(app, "POST", cookie, BASE, slice(`Rush ${i}`))),
    );
    for (const res of results) assert.equal(res.statusCode, 201, res.body);
    const left = await names();
    assert.equal(left.length, DEMO_CAP);
    for (const name of SAMPLE_NAMES) assert.ok(left.includes(name), name);
  });

  test("a demo save that fails does not hold up the next one in the queue", async () => {
    const cookie = await signInDemo();
    const delegate = app.prisma.savedView;
    const real = delegate.create.bind(delegate);
    let failed = false;
    const restore = stubQuery(delegate, "create", (...args: unknown[]) => {
      if (failed) return real(...(args as Parameters<typeof real>));
      failed = true;
      return Promise.reject(new Error("database went away"));
    });
    let results: LightMyRequestResponse[];
    try {
      results = await Promise.all(
        ["First", "Second"].map((name) => call(app, "POST", cookie, BASE, slice(name))),
      );
    } finally {
      restore();
    }
    assert.deepEqual(results.map((res) => res.statusCode).sort(), [201, 500]);
    assert.equal((await names()).length, DEMO_SAVED_VIEWS.length + 1);
  });

  test("a regular account at the cap gets 409 (no eviction) while a demo is configured", async () => {
    const cookie = await signInAs(app, A);
    for (let i = 0; i < DEMO_CAP; i += 1) await create(app, cookie, slice(`R${i}`));
    const res = await call(app, "POST", cookie, BASE, slice("R-extra"));
    assert.equal(res.statusCode, 409);
    assert.equal(await app.prisma.savedView.count({ where: { name: "R0" } }), 1);
  });

  test("two passes at once (two instances) both succeed with exactly the 2 samples", async () => {
    const outcomes = await Promise.all([
      restoreDemoSavedViewsUnlocked(app, demoId, {}),
      restoreDemoSavedViewsUnlocked(app, demoId, {}),
    ]);
    assert.equal(outcomes.length, 2);
    assert.deepEqual((await names()).sort(), [...SAMPLE_NAMES].sort());
  });

  test("parallel demo sign-ins: all 200, exactly the 2 samples", async () => {
    const results = await Promise.all([demoLogin(), demoLogin(), demoLogin()]);
    assert.deepEqual(
      results.map((res) => res.statusCode),
      [200, 200, 200],
    );
    assert.deepEqual((await names()).sort(), [...SAMPLE_NAMES].sort());
  });

  test("a failing restore still signs in; the next sign-in restores", async () => {
    const restore = stubQuery(app.prisma.savedView, "deleteMany", () =>
      Promise.reject(new Error("db down")),
    );
    try {
      await signInDemo();
    } finally {
      restore();
    }
    assert.deepEqual(await names(), []);
    await signInDemo();
    assert.deepEqual((await names()).sort(), [...SAMPLE_NAMES].sort());
  });

  test("both demo restores run together: a sign-in waits about one timeout, not two", async () => {
    let releaseViews: (err: Error) => void = () => {};
    let releaseAds: (err: Error) => void = () => {};
    const hangViews = stubQuery(
      app.prisma.savedView,
      "deleteMany",
      () =>
        new Promise((_, reject) => {
          releaseViews = reject;
        }),
    );
    const hangAds = stubQuery(
      app.prisma.lineItem,
      "findMany",
      () =>
        new Promise((_, reject) => {
          releaseAds = reject;
        }),
    );
    try {
      const started = Date.now();
      await signInDemo();
      const waited = Date.now() - started;
      assert.ok(waited >= DEMO_RESTORE_TIMEOUT_MS * 0.9, `waited ${waited} ms`);
      assert.ok(waited < DEMO_RESTORE_TIMEOUT_MS * 1.5, `waited ${waited} ms`);
    } finally {
      hangViews();
      hangAds();
      releaseViews(new Error("db timeout"));
      releaseAds(new Error("db timeout"));
    }
    // The released passes end and free their locks: the next sign-in restores
    await signInDemo();
    assert.deepEqual((await names()).sort(), [...SAMPLE_NAMES].sort());
  });
});
