import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { hash, needsRehash } from "argon2";
import { HASH_OPTIONS, hashPassword, verifyPassword } from "../src/modules/auth/service.js";
import { closeTestApp, createAccount, createTestAppWithEnv } from "./setup.js";

const PASSWORD = "password-123";
/** More than one running plus one waiting, so some logins find the queue full. */
const PARALLEL_LOGINS = 10;
const SERVICE_UNAVAILABLE = 503;

describe("password hashing", () => {
  test("the explicit options are the ones every stored hash was made with", async () => {
    // Stored hashes were made with the library's defaults (before the options were written out)
    const stored = await hash(PASSWORD);
    assert.equal(await verifyPassword(PASSWORD, stored), true, "an old hash still verifies");
    assert.equal(needsRehash(stored, HASH_OPTIONS), false, "same cost as before");
    const fresh = await hashPassword(PASSWORD);
    assert.equal(needsRehash(fresh, HASH_OPTIONS), false);
    assert.match(fresh, /^\$argon2id\$v=19\$m=65536,t=3,p=4\$/, "argon2id, 64 MiB, t=3, p=4");
  });

  test("a full hashing queue answers 503 with retry-after, never 401 or 500", async () => {
    const app = await createTestAppWithEnv({ HASH_CONCURRENCY: "1", HASH_QUEUE_MAX: "1" });
    try {
      await createAccount(app, "known@example.com", PASSWORD);
      // Known and unknown emails, and a sign-up: all of them hash
      const requests = Array.from({ length: PARALLEL_LOGINS }, (_, i) => {
        if (i === 0) {
          return app.inject({
            method: "POST",
            url: "/api/auth/register",
            payload: { email: "new@example.com", password: PASSWORD },
          });
        }
        const email = i % 2 ? "known@example.com" : `nobody-${i}@example.com`;
        return app.inject({
          method: "POST",
          url: "/api/auth/login",
          payload: { email, password: "wrong-password-1" },
        });
      });
      const responses = await Promise.all(requests);
      const codes = responses.map((res) => res.statusCode);
      const busy = responses.filter((res) => res.statusCode === SERVICE_UNAVAILABLE);
      assert.ok(busy.length > 0, `some requests find the queue full: ${codes.join(",")}`);
      for (const res of busy) {
        assert.ok(Number(res.headers["retry-after"]) > 0, "retry-after");
        assert.deepEqual(res.json(), { error: "Service Unavailable", statusCode: 503 });
      }
      for (const code of codes) {
        assert.ok([201, 401, 503].includes(code), `only 201/401/503: ${codes.join(",")}`);
      }
      // Once the queue is empty again, a login works
      const ok = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: "known@example.com", password: PASSWORD },
      });
      assert.equal(ok.statusCode, 200, "a login after the burst");
    } finally {
      await closeTestApp(app);
    }
  });
});
