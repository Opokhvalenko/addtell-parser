import { performance } from "node:perf_hooks";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { ATTR_HTTP_ROUTE } from "@opentelemetry/semantic-conventions";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import { recordRequest } from "../telemetry/index.js";
import { methodLabel, routeLabel } from "../telemetry/labels.js";
import { responseStatusOf, SERVER_ERROR } from "../utils/errors.js";

type ReqWithStart = FastifyRequest & { __t0?: number };

/**
 * Request metrics, and the route on the http server span that instrumentation-http opens (it
 * knows the URL, not the route pattern). Logs come from pino through instrumentation-pino, so
 * no second "request completed" record is written here. Without telemetry the span is a no-op.
 */
export default fp(
  async (app: FastifyInstance) => {
    app.addHook("onRequest", async (req: ReqWithStart) => {
      req.__t0 = performance.now();
      const span = trace.getActiveSpan();
      if (!span) return;
      const route = routeLabel(req);
      span.setAttribute(ATTR_HTTP_ROUTE, route);
      span.updateName(`${methodLabel(req.method)} ${route}`);
    });

    app.addHook("onResponse", async (req: ReqWithStart, reply: FastifyReply) => {
      const dur = req.__t0 ? performance.now() - req.__t0 : 0;
      recordRequest(methodLabel(req.method), routeLabel(req), reply.statusCode, dur);
    });

    app.addHook("onError", async (_req: FastifyRequest, _reply: FastifyReply, err: Error) => {
      const span = trace.getActiveSpan();
      // A 4xx is the client's mistake, not a failed request (OTel http semantic conventions).
      // The status is the one the error handler answers with: a unique violation is a 409.
      if (!span || responseStatusOf(err) < SERVER_ERROR) return;
      // The exporter's sanitizer cuts messages that quote values (see telemetry/sanitize.ts)
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
    });

    app.log.info("OpenTelemetry plugin registered");
  },
  { name: "otel" },
);
