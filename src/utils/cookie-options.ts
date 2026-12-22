/** The config keys the `Secure` rule reads. */
export type SecureCookieConfig = { NODE_ENV?: string; COOKIE_SECURE?: string };

/**
 * One `Secure` rule for every cookie the API sets: always in production (no setting can turn it
 * off there), and outside production only when `COOKIE_SECURE=true` (local https). Only this
 * rule is shared: `SameSite` differs on purpose (session cookies are first-party `Lax`, the
 * anonymous `uid` is read from third-party pages and is `None` in production).
 */
export function secureCookies(config: SecureCookieConfig): boolean {
  return config.NODE_ENV === "production" || config.COOKIE_SECURE === "true";
}
