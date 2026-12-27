import { setTimeout as sleep } from "node:timers/promises";

const POLL_MS = 10;

/** `promise`, or a failure naming `what` once `ms` pass: a test fails instead of hanging. */
export async function withinDeadline<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  const late = sleep(ms).then(() => {
    throw new Error(`${what} did not settle within ${ms} ms`);
  });
  return Promise.race([promise, late]);
}

/** Polls `check` every few ms until it holds, or fails naming `what` once `ms` pass. */
export async function eventually(check: () => boolean, ms: number, what: string): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error(`${what} within ${ms} ms`);
    await sleep(POLL_MS);
  }
}
