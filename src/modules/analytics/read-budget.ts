/** Who spends a Tinybird read: the public audience summary or a signed-in user's `/stats`. */
export const READ_SHARES = ["summary", "stats"] as const;
export type ReadShare = (typeof READ_SHARES)[number];

/** A read refused because its share of today's Tinybird requests is spent (or Tinybird said 429). */
export class ReadBudgetExceededError extends Error {
  constructor(
    readonly share: ReadShare,
    message = `analytics: the ${share} read budget for today is spent`,
  ) {
    super(message);
    this.name = "ReadBudgetExceededError";
  }
}

export interface ReadBudget {
  /** Counts one read for `share`, or throws `ReadBudgetExceededError` when none are left today. */
  take(share: ReadShare): void;
  /** Reads counted for `share` since the start of the current UTC day. */
  used(share: ReadShare): number;
}

/**
 * Reads per UTC day, per share, so a flood of `/stats` cannot spend the summary's reads. In memory
 * and per process: a restart starts from zero (accepted, plan Q7; Tinybird's own 429 still stops
 * reads, and the start-up check leaves 300 of the 1,000 daily requests unshared).
 */
export function createReadBudget(
  limits: Readonly<Record<ReadShare, number>>,
  now: () => number = Date.now,
): ReadBudget {
  let day = utcDay(now());
  const counts: Record<ReadShare, number> = { summary: 0, stats: 0 };

  const roll = () => {
    const today = utcDay(now());
    if (today === day) return;
    day = today;
    for (const share of READ_SHARES) counts[share] = 0;
  };

  return {
    take(share) {
      roll();
      // Written as "not below" so a NaN limit refuses instead of allowing every read
      if (!(counts[share] < limits[share])) throw new ReadBudgetExceededError(share);
      counts[share] += 1;
    },
    used(share) {
      roll();
      return counts[share];
    },
  };
}

const DAY_MS = 86_400_000;

function utcDay(ms: number): number {
  return Math.floor(ms / DAY_MS);
}
