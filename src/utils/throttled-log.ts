const MINUTE_MS = 60_000;

export type Schedule = (fn: () => void, ms: number) => void;
const scheduleUnref: Schedule = (fn, ms) => {
  setTimeout(fn, ms).unref();
};

/** The part of a logger this needs; Fastify's `app.log` fits. Called through, so it can be mocked. */
type WarnLog = { warn(obj: object, msg: string): void };

/**
 * Counts by reason and writes them as one warn line at most once a minute (a flood must not turn
 * into a flood of log lines). Counts held back in a minute are logged when it ends.
 */
export function createThrottledCountLog<Reason extends string>(opts: {
  log: WarnLog;
  message: string;
  /** The key of the counts in the log line. */
  field: string;
  now?: (() => number) | undefined;
  schedule?: Schedule | undefined;
}) {
  const now = opts.now ?? Date.now;
  const schedule = opts.schedule ?? scheduleUnref;
  let pending: Partial<Record<Reason, number>> = {};
  let loggedAt = Number.NEGATIVE_INFINITY;
  let timerSet = false;

  const untilNextLine = () => loggedAt + MINUTE_MS - now();

  function log() {
    loggedAt = now();
    opts.log.warn({ [opts.field]: pending }, opts.message);
    pending = {};
  }

  function setTimer() {
    timerSet = true;
    // Never longer than a minute, even if the wall clock was set back
    schedule(onTimer, Math.min(untilNextLine(), MINUTE_MS));
  }

  // A timer may fire after a line was already written in the meantime: it then waits again
  function onTimer() {
    timerSet = false;
    if (Object.keys(pending).length === 0) return;
    if (untilNextLine() <= 0) log();
    else setTimer();
  }

  return function record(reason: Reason, n: number) {
    if (n <= 0) return;
    pending[reason] = (pending[reason] ?? 0) + n;
    if (untilNextLine() <= 0) log();
    else if (!timerSet) setTimer();
  };
}
