/** The queue was full: the task was refused without running. */
export class SemaphoreFullError extends Error {
  constructor() {
    super("Too many tasks waiting");
  }
}

export type SemaphoreOptions = {
  /** Tasks running at once. */
  concurrency: number;
  /** Tasks waiting at most; one more is refused with `SemaphoreFullError`. */
  maxQueue: number;
};

export type Semaphore = {
  run<T>(task: () => Promise<T>): Promise<T>;
  active(): number;
  queued(): number;
};

/**
 * At most `concurrency` tasks at once, the rest wait in arrival order. The queue is bounded, so
 * a flood is refused at once instead of piling up in memory. A task that throws still frees its
 * place.
 */
export function createSemaphore({ concurrency, maxQueue }: SemaphoreOptions): Semaphore {
  let running = 0;
  const waiting: Array<() => void> = [];

  const acquire = async (): Promise<void> => {
    if (running < concurrency) {
      running++;
      return;
    }
    if (waiting.length >= maxQueue) throw new SemaphoreFullError();
    // The place is handed over by `release`, so `running` does not change here
    await new Promise<void>((resolve) => waiting.push(resolve));
  };

  const release = (): void => {
    const next = waiting.shift();
    if (next) next();
    else running--;
  };

  return {
    async run(task) {
      await acquire();
      try {
        return await task();
      } finally {
        release();
      }
    },
    active: () => running,
    queued: () => waiting.length,
  };
}
