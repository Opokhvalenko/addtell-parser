/**
 * Rejects when `promise` has not settled after `ms`; the timer is cleared once it settles. The
 * timer is not unref'd: a caller waiting on it must keep the process alive until it fires.
 */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
