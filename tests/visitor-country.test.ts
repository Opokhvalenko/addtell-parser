import { strict as assert } from "node:assert";
import type { IncomingHttpHeaders } from "node:http";
import { describe, test } from "node:test";
import { EDGE_SECRET_HEADER, edgeSecretDigests } from "../src/utils/client-ip.js";
import {
  UNKNOWN_COUNTRY,
  VISITOR_COUNTRY_HEADER,
  visitorCountry,
} from "../src/utils/visitor-country.js";

const SECRET = "site-secret";
const PREVIOUS = "old-site-secret";
const digests = edgeSecretDigests([SECRET, PREVIOUS]);

const headers = (
  country: string | string[] | undefined,
  // null: no secret header (undefined would take the default)
  secret: string | string[] | null = SECRET,
): IncomingHttpHeaders => ({
  ...(secret === null ? {} : { [EDGE_SECRET_HEADER]: secret }),
  ...(country === undefined ? {} : { [VISITOR_COUNTRY_HEADER]: country }),
});

describe("visitorCountry: the site's header, only next to the edge secret", () => {
  test("a matching secret (current or previous) and two letters: the country, upper-cased", () => {
    assert.equal(visitorCountry(headers("UA"), digests), "UA");
    assert.equal(visitorCountry(headers("ua"), digests), "UA", "lower case");
    assert.equal(visitorCountry(headers("De", PREVIOUS), digests), "DE", "previous secret");
  });

  test("no secret, a wrong one, or none configured here: unknown", () => {
    assert.equal(visitorCountry(headers("UA", null), digests), UNKNOWN_COUNTRY, "no secret");
    assert.equal(visitorCountry(headers("UA", "guess"), digests), UNKNOWN_COUNTRY, "wrong");
    assert.equal(visitorCountry(headers("UA", ""), digests), UNKNOWN_COUNTRY, "empty secret");
    assert.equal(
      visitorCountry(headers("UA", [SECRET, SECRET]), digests),
      UNKNOWN_COUNTRY,
      "two secret headers",
    );
    assert.equal(
      visitorCountry(headers("UA"), edgeSecretDigests([undefined, ""])),
      UNKNOWN_COUNTRY,
      "no secret configured",
    );
  });

  test("anything but two letters A–Z: unknown", () => {
    for (const value of [undefined, "", "U", "U1", "UKR", " UA", "ÜA", "UA, DE", ["UA", "DE"]]) {
      assert.equal(
        visitorCountry(headers(value), digests),
        UNKNOWN_COUNTRY,
        `country ${JSON.stringify(value)}`,
      );
    }
  });
});
