import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { createSemaphore, SemaphoreFullError } from "../src/utils/semaphore.js";

/** A task the test finishes by hand, so the order of events is exact. */
function deferred() {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets every settled promise run its callbacks. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A broken semaphore leaves a task waiting for ever: fail with a message instead of hanging. */
const SETTLE_MS = 500;
function within<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: still waiting`)), SETTLE_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

describe("semaphore", () => {
  test("runs at most `concurrency` tasks at once, the rest in arrival order", async () => {
    const slots = createSemaphore({ concurrency: 2, maxQueue: 10 });
    const tasks = Array.from({ length: 5 }, deferred);
    const started: number[] = [];
    let running = 0;
    let peak = 0;
    const runs = tasks.map((task, i) =>
      slots.run(async () => {
        started.push(i);
        running++;
        peak = Math.max(peak, running);
        await task.promise;
        running--;
        return i;
      }),
    );

    await flush();
    assert.deepEqual(started, [0, 1], "only two start");
    assert.equal(slots.queued(), 3, "the rest wait");
    // The second one ends first: the next in the queue (2) takes its place, not a later one
    tasks[1]?.resolve();
    await flush();
    assert.deepEqual(started, [0, 1, 2]);
    for (const task of tasks) task.resolve();
    assert.deepEqual(await Promise.all(runs), [0, 1, 2, 3, 4], "each run returns its own result");
    assert.equal(peak, 2, "never more than two at once");
    assert.equal(slots.active(), 0);
    assert.equal(slots.queued(), 0);
  });

  test("a full queue refuses at once, without running the task", async () => {
    const slots = createSemaphore({ concurrency: 1, maxQueue: 1 });
    const first = deferred();
    let ranExtra = false;
    const running = slots.run(() => first.promise);
    const waiting = slots.run(async () => "queued");
    await assert.rejects(
      within(
        slots.run(async () => {
          ranExtra = true;
        }),
        "the task past the queue",
      ),
      SemaphoreFullError,
    );
    assert.equal(ranExtra, false, "the refused task never runs");
    first.resolve();
    await running;
    assert.equal(await waiting, "queued", "the queued task still runs");
  });

  test("a task that throws frees its place for the next one", async () => {
    const slots = createSemaphore({ concurrency: 1, maxQueue: 1 });
    const failing = deferred();
    const first = slots.run(() => failing.promise);
    const next = slots.run(async () => "next");
    failing.reject(new Error("boom"));
    await assert.rejects(first, /boom/);
    assert.equal(await within(next, "the task after the failed one"), "next");
    assert.equal(slots.active(), 0);
  });

  test("a task that throws synchronously is a rejection, and frees its place", async () => {
    const slots = createSemaphore({ concurrency: 1, maxQueue: 0 });
    await assert.rejects(
      slots.run(() => {
        throw new Error("sync");
      }),
      /sync/,
    );
    assert.equal(
      await within(
        slots.run(async () => "after"),
        "the task after the throw",
      ),
      "after",
    );
  });
});
