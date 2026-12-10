import type { Config } from "./schema.js";

type AccountConfig = Pick<Config, "PUBLIC_AD_OWNER_EMAILS" | "DEMO_ACCOUNT_EMAIL">;

/** Operator emails from `PUBLIC_AD_OWNER_EMAILS`, lower case like stored emails. */
export function publicOwnerEmails(config: AccountConfig): string[] {
  return config.PUBLIC_AD_OWNER_EMAILS.split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Accounts nobody may create through open registration: an operator's ads are shown to every
 * visitor, and the demo account is shared. Registering one of these emails first would hand
 * that power to whoever did it (e.g. on a fresh database before the seed runs).
 */
export function reservedEmails(config: AccountConfig): Set<string> {
  const reserved = new Set(publicOwnerEmails(config));
  const demo = config.DEMO_ACCOUNT_EMAIL?.trim().toLowerCase();
  if (demo) reserved.add(demo);
  return reserved;
}

/** The demo account has no password: if it were an operator, anyone could publish to everyone. */
export function assertDemoIsNotOperator(config: AccountConfig): void {
  const demo = config.DEMO_ACCOUNT_EMAIL?.trim().toLowerCase();
  if (demo && publicOwnerEmails(config).includes(demo)) {
    throw new Error("DEMO_ACCOUNT_EMAIL must not be listed in PUBLIC_AD_OWNER_EMAILS");
  }
}
