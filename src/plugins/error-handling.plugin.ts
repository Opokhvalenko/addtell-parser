import { STATUS_CODES } from "node:http";
import type { FastifyError } from "fastify";
import fp from "fastify-plugin";
import { pathOf } from "../telemetry/labels.js";
import { CONFLICT, isUniqueViolation, responseStatusOf, SERVER_ERROR } from "../utils/errors.js";

/** Fastify passes anything that was thrown; any object is read for these fields. */
function asFastifyError(error: unknown): Partial<FastifyError> {
  return typeof error === "object" && error !== null ? (error as Partial<FastifyError>) : {};
}

// Logged URLs go without the query string: it may carry tokens or personal data
export default fp(
  async (app) => {
    app.setErrorHandler(async (error, request, reply) => {
      const statusCode = responseStatusOf(error);
      const err = asFastifyError(error);
      // Unique-constraint violations: a client conflict, but never say which value exists
      if (isUniqueViolation(error)) {
        request.log.warn(
          { code: err.code, url: pathOf(request.url) },
          "Unique constraint violation",
        );
        return reply.code(CONFLICT).send({ error: "Conflict", statusCode: CONFLICT });
      }

      if (statusCode >= SERVER_ERROR) {
        // A route that answers 502/503/504 on purpose (an upstream failed) is not a bug here
        const deliberate = statusCode !== SERVER_ERROR;
        request.log[deliberate ? "warn" : "error"](
          { err: error, url: pathOf(request.url), method: request.method },
          deliberate ? "Dependency error" : "Unhandled error",
        );
        // Only the status text: details (stack, upstream messages, hostnames) stay in the logs
        return reply
          .code(statusCode)
          .send({ error: STATUS_CODES[statusCode] ?? STATUS_CODES[SERVER_ERROR], statusCode });
      }

      request.log.warn({ statusCode, url: pathOf(request.url), msg: err.message }, "Client error");
      return reply
        .code(statusCode)
        .send({ error: err.message ?? STATUS_CODES[statusCode], statusCode });
    });

    app.setNotFoundHandler(async (request, reply) => {
      reply.code(404);
      return {
        error: "Not Found",
        statusCode: 404,
        message: `Route ${request.method}:${request.url} not found`,
      };
    });

    app.log.info("Error handling plugin registered");
  },
  {
    name: "error-handling",
  },
);
