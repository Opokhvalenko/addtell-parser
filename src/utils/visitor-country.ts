/**
 * The visitor's country for ad targeting. The site's middleware (Vercel) names it in its own
 * header from the edge's geolocation, next to the edge secret only the site's project has. The
 * secret proves the request came through the site, not who wrote the header: the middleware must
 * delete a client-sent one before adding its own. Anything else, a direct request included, is
 * `unknown`: a targeted ad is then not served.
 */
import type { IncomingHttpHeaders } from "node:http";
import { EDGE_SECRET_HEADER, type EdgeSecretDigests, matchesEdgeSecret } from "./client-ip.js";

export const VISITOR_COUNTRY_HEADER = "x-adtell-visitor-country";
export const UNKNOWN_COUNTRY = "unknown";

/** ISO 3166 alpha-2 shape; lower case is upper-cased. */
const COUNTRY_CODE = /^[A-Za-z]{2}$/;

/** The upper-case country the site's middleware named, or `unknown`. */
export function visitorCountry(headers: IncomingHttpHeaders, digests: EdgeSecretDigests): string {
  const secret = headers[EDGE_SECRET_HEADER];
  if (secret === undefined || !matchesEdgeSecret(secret, digests)) return UNKNOWN_COUNTRY;
  const country = headers[VISITOR_COUNTRY_HEADER];
  if (typeof country !== "string" || !COUNTRY_CODE.test(country)) return UNKNOWN_COUNTRY;
  return country.toUpperCase();
}
