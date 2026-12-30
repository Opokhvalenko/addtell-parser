import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import {
  authGlobalLimit,
  authRateLimit,
  loginPerEmailLimit,
  registerPerIpLimit,
} from "../../plugins/rate-limit.plugin.js";
import { described, errorResponses } from "../../utils/api-docs.js";
import { createSemaphore, SemaphoreFullError } from "../../utils/semaphore.js";
import { restoreDemoAdsForSignIn } from "../adserver/demo-ads.js";
import { restoreDemoSavedViewsForSignIn } from "../saved-views/demo.js";
import {
  DemoBodySchema,
  type LoginBody,
  LoginBodySchema,
  type RegisterBody,
  RegisterBodySchema,
  SessionUserSchema,
} from "./schemas.js";
import {
  EmailTakenError,
  findDemoUser,
  InvalidCredentialsError,
  loginUser,
  normalizeEmail,
  registerUser,
  warmUpLoginTiming,
} from "./service.js";
import {
  clearSessionCookies,
  endSession,
  REFRESH_COOKIE,
  rotateSession,
  type SessionUser,
  startDemoSession,
  startSession,
} from "./session.js";

/** A hash takes a fraction of a second: a queue that was full is free again by then. */
const HASH_BUSY_RETRY_SECONDS = 1;
const TAGS = ["auth"];

/**
 * For logout and refresh: a form on another site can post to them (as text/plain). It comes
 * without the visitor's cookies (SameSite=Lax), yet the answer would clear them. The browser
 * sets this header itself, a page cannot change it.
 */
async function refuseOtherSites(req: FastifyRequest): Promise<void> {
  if (req.headers["sec-fetch-site"] === "cross-site") {
    throw req.server.httpErrors.forbidden("Requests from other sites are not allowed");
  }
}

const routes: FastifyPluginAsync = async (app) => {
  await warmUpLoginTiming();
  const authLimit = authRateLimit(app);
  // Runs after validation: the body is a valid LoginBody here
  const perEmailLimit = loginPerEmailLimit(app, (req) =>
    normalizeEmail((req.body as LoginBody).email),
  );
  const registerLimit = registerPerIpLimit(app);
  // One bucket for both routes; after the per-client checks, so one client cannot fill it
  const globalLimit = authGlobalLimit(app);
  // Each hash takes 64 MiB and a thread of the pool: a few at once, a short queue, then 503
  const hashing = createSemaphore({
    concurrency: app.config.HASH_CONCURRENCY,
    maxQueue: app.config.HASH_QUEUE_MAX,
  });
  // The client gets only the status text (the error handler hides 5xx messages); this one is logged
  const busy = (reply: FastifyReply) => {
    reply.header("retry-after", HASH_BUSY_RETRY_SECONDS);
    return app.httpErrors.serviceUnavailable("Too many sign-ins at once, try again shortly");
  };

  const readRefreshCookie = (raw: string | undefined): string | undefined => {
    if (!raw) return undefined;
    const { valid, value } = app.unsignCookie(raw);
    return valid && value ? value : undefined;
  };

  app.post<{ Body: RegisterBody }>(
    "/register",
    {
      config: { public: true, rateLimit: authLimit },
      preHandler: [registerLimit, globalLimit],
      schema: {
        tags: TAGS,
        summary: "Create an account and start a session (sets the session cookies)",
        body: RegisterBodySchema,
        response: { 201: SessionUserSchema, ...errorResponses(400, 409, 429, 503) },
      },
    },
    async (req, reply) => {
      try {
        const user = await registerUser(app, hashing, req.body.email, req.body.password);
        await startSession(app, reply, user);
        return reply.code(201).send(user);
      } catch (error) {
        if (error instanceof EmailTakenError) return reply.conflict(error.message);
        if (error instanceof SemaphoreFullError) throw busy(reply);
        throw error;
      }
    },
  );

  app.post<{ Body: LoginBody }>(
    "/login",
    {
      config: { public: true, rateLimit: authLimit },
      preHandler: [perEmailLimit, globalLimit],
      schema: {
        tags: TAGS,
        summary: "Sign in with email and password (sets the session cookies)",
        body: LoginBodySchema,
        response: { 200: SessionUserSchema, ...errorResponses(400, 401, 429, 503) },
      },
    },
    async (req, reply) => {
      try {
        const user = await loginUser(app, hashing, req.body.email, req.body.password);
        await startSession(app, reply, user);
        return user;
      } catch (error) {
        if (error instanceof InvalidCredentialsError) return reply.unauthorized();
        if (error instanceof SemaphoreFullError) throw busy(reply);
        throw error;
      }
    },
  );

  // The demo button of the site: a session of the configured demo account, no password. Its
  // password stays private, so failed logins cannot lock recruiters out of the demo
  app.post(
    "/demo",
    {
      config: { public: true, rateLimit: authLimit },
      schema: {
        tags: TAGS,
        summary: "Sign in to the demo account, no password (sets the session cookies)",
        body: DemoBodySchema,
        response: { 200: SessionUserSchema, ...errorResponses(400, 404, 429) },
      },
    },
    async (req, reply) => {
      const demo = await findDemoUser(app);
      if (!demo) return reply.notFound();
      await startDemoSession(app, reply, demo);
      // Awaited, so «My ads» and the saved views are full on the first fetch; both are bounded,
      // never throw and run together, so the sign-in waits at most one timeout
      await Promise.all([
        restoreDemoAdsForSignIn(app, demo.id, req.log),
        restoreDemoSavedViewsForSignIn(app, demo.id, req.log),
      ]);
      return demo;
    },
  );

  app.post(
    "/refresh",
    {
      config: { public: true, rateLimit: authLimit },
      preHandler: refuseOtherSites,
      schema: {
        tags: TAGS,
        summary: "Renew the session from the refresh cookie",
        response: { 200: SessionUserSchema, ...errorResponses(401, 403, 409, 429) },
      },
    },
    async (req, reply) => {
      const refreshToken = readRefreshCookie(req.cookies?.[REFRESH_COOKIE]);
      const result = refreshToken ? await rotateSession(app, reply, refreshToken) : undefined;
      if (result?.outcome === "renewed") return result.user;
      // Not a 401: the session most likely goes on, and a 401 would make the site forget it
      if (result?.outcome === "lost_race") {
        return reply.conflict("The refresh token was used a moment ago, try again");
      }
      clearSessionCookies(app, reply);
      return reply.unauthorized();
    },
  );

  app.get(
    "/me",
    {
      preHandler: app.authenticate,
      schema: {
        tags: TAGS,
        summary: "The signed-in user",
        response: { 200: SessionUserSchema, ...errorResponses(401, 429) },
      },
    },
    async (req) => {
      const { id, email } = req.user as SessionUser;
      return { id, email };
    },
  );

  app.post(
    "/logout",
    {
      config: { public: true },
      preHandler: refuseOtherSites,
      schema: {
        tags: TAGS,
        summary: "End the session and clear the session cookies",
        response: { 200: described("`{ ok: true }`"), ...errorResponses(403, 429) },
      },
    },
    async (req, reply) => {
      await endSession(app, reply, readRefreshCookie(req.cookies?.[REFRESH_COOKIE]));
      return { ok: true };
    },
  );
};

export default routes;
