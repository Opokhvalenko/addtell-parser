import fp from "fastify-plugin";
import { BAD_REQUEST } from "../utils/errors.js";
import { hasNonFiniteNumber, NON_FINITE_MESSAGE } from "../utils/finite-numbers.js";

/**
 * Ajv coerces the text "Infinity" or "1e400" to Infinity and then skips minimum / maximum, so a
 * validated body can still carry a number that is not finite. One hook after validation, before
 * every handler, refuses such a body: no route has to list its number fields.
 */
export default fp(
  async (app) => {
    app.addHook("preHandler", async (request) => {
      if (hasNonFiniteNumber(request.body)) {
        throw Object.assign(new Error(NON_FINITE_MESSAGE), { statusCode: BAD_REQUEST });
      }
    });
  },
  { name: "finite-numbers" },
);
