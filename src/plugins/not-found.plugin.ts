import fp from "fastify-plugin";

/**
 * Unknown paths answer 404 and count against the client's anonymous bucket: no route means no
 * route limit, so without it a scanner could try paths without end. Registered after the
 * rate-limit plugin, which provides the bucket.
 */
export default fp(
  async (app) => {
    // Counted in onRequest, before the body is read: a broken or oversized body would otherwise
    // be answered 400/413/415 by the parser and never reach the handler's own hooks
    app.addHook("onRequest", async (req, reply) => {
      if (req.is404) await app.anonymousLimit(req, reply);
    });
    // A route that finds nothing (`reply.callNotFound()`, e.g. a missing static file) comes here
    // without the check above; a request already counted is not counted again
    app.setNotFoundHandler({ preHandler: app.anonymousLimit }, async (request, reply) => {
      reply.code(404);
      return {
        error: "Not Found",
        statusCode: 404,
        message: `Route ${request.method}:${request.url} not found`,
      };
    });
  },
  {
    name: "not-found",
    dependencies: ["error-handling"],
    decorators: { fastify: ["anonymousLimit"] },
  },
);
