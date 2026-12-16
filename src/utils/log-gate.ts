/**
 * Lets a log line through at most once per `intervalMs`: an outage that fails every request must
 * not turn into a log line per request. Returns true when the caller may log now.
 */
export function createLogGate(intervalMs: number, now: () => number = Date.now): () => boolean {
  let loggedAt = Number.NEGATIVE_INFINITY;
  return () => {
    const at = now();
    // A clock set back counts as a new interval, never as a silence that lasts until it catches up
    if (at - loggedAt < intervalMs && at >= loggedAt) return false;
    loggedAt = at;
    return true;
  };
}
