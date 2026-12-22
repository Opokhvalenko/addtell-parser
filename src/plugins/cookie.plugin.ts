import { randomUUID } from "node:crypto";
import type { CookieSerializeOptions } from "@fastify/cookie";
import fp from "fastify-plugin";
import { secureCookies } from "../utils/cookie-options.js";

declare module "fastify" {
  interface FastifyRequest {
    uid?: string;
  }
}

const UID_COOKIE = "uid";
const SECONDS_PER_DAY = 24 * 60 * 60;
const UID_COOKIE_MAX_AGE_SECONDS = 365 * SECONDS_PER_DAY;
/**
 * The anonymous id is needed only for frequency capping in the bid route. Setting it on every
 * response would also put it on long-cached static files, where a shared cache could hand one
 * id to every visitor.
 */
const UID_ROUTES = new Set(["/api/bid"]);

type CfgExtra = { COOKIE_SECURE?: "true" | "false"; APP_ORIGIN?: string };

export default fp(
  async (app) => {
    const cfg = app.config as typeof app.config & CfgExtra;
    const isProd = cfg.NODE_ENV === "production";
    const sameSite: "lax" | "none" =
      isProd && !(cfg.APP_ORIGIN ?? "").includes("localhost") ? "none" : "lax";
    // `SameSite=None` is rejected by browsers without `Secure`: production is always Secure
    const uidCookieOptions: CookieSerializeOptions = {
      path: "/",
      httpOnly: true,
      sameSite,
      secure: secureCookies(cfg),
      maxAge: UID_COOKIE_MAX_AGE_SECONDS,
      signed: true,
    };

    app.addHook("onRequest", async (req, reply) => {
      if (!UID_ROUTES.has(req.routeOptions?.url ?? "")) return;
      const raw = req.cookies?.[UID_COOKIE] as string | undefined;
      let id: string | undefined;

      if (raw) {
        const { valid, value, renew } = req.unsignCookie(raw);
        if (valid) {
          id = String(value);
          if (renew) reply.setCookie(UID_COOKIE, id, uidCookieOptions);
        }
      }
      if (!id) {
        id = randomUUID();
        reply.setCookie(UID_COOKIE, id, uidCookieOptions);
      }
      req.uid = id;
    });
  },
  { name: "uid-cookie", dependencies: ["jwt"] },
);
