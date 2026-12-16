/**
 * The one source of the test Redis address. `npm run test:db` and CI start `redis:7-alpine` on
 * port 6380 with this password; it is a fixed test value, not a credential. `REDIS_TEST_URL`
 * overrides the address, and `test-env.mjs` refuses it unless the host is local.
 */
export const REDIS_TEST_PASSWORD = "adtell-test-only";

const DEFAULT_REDIS_TEST_URL = `redis://:${REDIS_TEST_PASSWORD}@localhost:6380`;

export const REDIS_TEST_URL = process.env.REDIS_TEST_URL || DEFAULT_REDIS_TEST_URL;
