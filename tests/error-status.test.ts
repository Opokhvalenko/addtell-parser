import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { PrismaClientKnownRequestError } from "@prisma/client/runtime/library";
import { responseStatusOf } from "../src/utils/errors.js";

describe("the status an error is answered with", () => {
  const cases: [string, unknown, number][] = [
    [
      "a Prisma unique violation",
      new PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "6.19.3",
      }),
      409,
    ],
    ["a unique violation by shape (a second copy of the Prisma class)", { code: "P2002" }, 409],
    ["another Prisma error", { code: "P2025" }, 500],
    ["a validation error", { validation: [{}], statusCode: 400 }, 400],
    ["a validation error without a status", { validation: [{}] }, 400],
    ["the rate limiter's plain object", { statusCode: 429 }, 429],
    ["an upstream failure", Object.assign(new Error("x"), { statusCode: 502 }), 502],
    ["a success status thrown", { statusCode: 200 }, 500],
    ["a redirect thrown", { statusCode: 302 }, 500],
    ["a status Fastify cannot send", { statusCode: 700 }, 500],
    ["a fractional status", { statusCode: 450.5 }, 500],
    ["an infinite status", { statusCode: Number.POSITIVE_INFINITY }, 500],
    ["a status as a string", { statusCode: "429" }, 500],
    ["a plain error", new Error("boom"), 500],
    ["a thrown string", "boom", 500],
    ["null", null, 500],
  ];
  for (const [name, error, status] of cases) {
    test(`${name}: ${status}`, () => {
      assert.equal(responseStatusOf(error), status);
    });
  }
});
