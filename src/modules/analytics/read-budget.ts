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

/** One client has used its part of the day; others may still read. Never says which client. */
export class ClientShareExceededError extends ReadBudgetExceededError {
  constructor(share: ReadShare) {
    super(share, `analytics: one client has used its part of today's ${share} reads`);
    this.name = "ClientShareExceededError";
  }
}

export interface ReadBudget {
  /**
   * Counts one read for `share`, or throws `ReadBudgetExceededError` when none are left today.
   * With `client` (an address) it also counts against that client's part of the share.
   */
  take(share: ReadShare, client?: string): void;
  /** Reads counted for `share` since the start of the current UTC day. */
  used(share: ReadShare): number;
}

/**
 * One client may use a third of a share: with 300 Stats reads a day that is 100, about 50
 * different views (the table and the chart are a read each).
 */
const CLIENTS_PER_SHARE = 3;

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
  /** Only accepted reads are counted, so there are never more keys than reads in a day. */
  const clientCounts = new Map<string, number>();

  const roll = () => {
    const today = utcDay(now());
    if (today === day) return;
    day = today;
    for (const share of READ_SHARES) counts[share] = 0;
    clientCounts.clear();
  };

  const takeForClient = (share: ReadShare, client: string) => {
    const key = `${share}:${client}`;
    const used = clientCounts.get(key) ?? 0;
    const allowed = Math.max(1, Math.floor(limits[share] / CLIENTS_PER_SHARE));
    if (used >= allowed) throw new ClientShareExceededError(share);
    clientCounts.set(key, used + 1);
  };

  return {
    take(share, client) {
      roll();
      // Written as "not below" so a NaN limit refuses instead of allowing every read
      if (!(counts[share] < limits[share])) throw new ReadBudgetExceededError(share);
      if (client !== undefined) takeForClient(share, client);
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
