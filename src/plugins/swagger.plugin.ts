import swagger from "@fastify/swagger";
import swaggerUi, { type FastifySwaggerUiOptions } from "@fastify/swagger-ui";
import type { FastifySchema, RouteOptions } from "fastify";
import fp from "fastify-plugin";
import { deployedVersion } from "../config/version.js";
import { accessCookieName } from "../modules/auth/session.js";

function isTrue(v: unknown) {
  return String(v).toLowerCase() === "true";
}

/**
 * Marks a route that skips authentication (`config: { public: true }`, see jwt.plugin.ts) as
 * needing no security in the spec; every other route keeps the global requirement.
 */
export function publicRouteSecurity({
  schema,
  url,
  route,
}: {
  schema: FastifySchema;
  url: string;
  route: RouteOptions;
}): { schema: FastifySchema; url: string } {
  if (route.config?.public !== true) return { schema, url };
  return { schema: { ...schema, security: [] }, url };
}

export type DocsConfig = { NODE_ENV?: string; SWAGGER_ENABLE?: string; SWAGGER_UI?: string };

/**
 * Which docs are served. Unset flags mean on in development and test, off in production.
 * `spec` builds the OpenAPI document; `ui` serves /docs, /docs/json and /docs/yaml (the
 * swagger-ui plugin registers all three, so without it the spec is not served either).
 */
export function docsFlags(cfg: DocsConfig): { spec: boolean; ui: boolean } {
  const onByDefault = cfg.NODE_ENV !== "production";
  // Set means only "true" (any case) is on, so an empty value turns the docs off
  const flag = (value: string | undefined) => (value === undefined ? onByDefault : isTrue(value));
  return { spec: flag(cfg.SWAGGER_ENABLE), ui: flag(cfg.SWAGGER_UI) };
}

/** Headers the served spec depends on: a shared cache must not hand one client's URL to another. */
export const SPEC_VARY = "Host, X-Forwarded-Host, X-Forwarded-Proto";

/** The served spec is per request (see SPEC_VARY), so no cache may keep it. */
export const SPEC_CACHE_CONTROL = "no-store";

/**
 * Adds SPEC_VARY to a Vary value another plugin set (CORS sets `Origin`), without dropping it.
 * `*` already means "varies on everything" and stays as it is.
 */
export function mergeVary(existing: unknown): string {
  const current = Array.isArray(existing) ? existing.join(", ") : String(existing ?? "");
  if (current.trim() === "*") return "*";
  return [current, SPEC_VARY].filter((part) => part.trim() !== "").join(", ");
}

const SERVER_DESCRIPTION = "Server";

function withServers(s: Readonly<Record<string, unknown>>, url: string): Record<string, unknown> {
  return { ...s, servers: [{ url, description: SERVER_DESCRIPTION }] };
}

export default fp(
  async (app) => {
    const cfg = app.config;
    const isProd = cfg.NODE_ENV === "production";

    const { spec: swaggerEnabled, ui: uiEnabled } = docsFlags(cfg);

    if (!swaggerEnabled) {
      app.log.info("Swagger disabled");
      return;
    }

    // The API's own address (APP_ORIGIN is the web app's); used when a request has no Host
    const baseUrl = cfg.PUBLIC_URL;

    await app.register(swagger, {
      openapi: {
        openapi: "3.0.0",
        info: {
          title: "AdTell API",
          version: deployedVersion(cfg),
          description: "AdTell - AdServer Platform API Documentation",
        },
        servers: [{ url: baseUrl, description: SERVER_DESCRIPTION }],
        components: {
          securitySchemes: {
            cookieAuth: {
              type: "apiKey",
              in: "cookie",
              name: accessCookieName(app),
              description:
                "The browser session: a signed access-token cookie set by /api/auth/login. " +
                "This only documents where auth lives; the value cannot be typed in by hand.",
            },
            bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
          },
        },
        // Either scheme is enough
        security: [{ cookieAuth: [] }, { bearerAuth: [] }],
      },
      hideUntagged: false,
      transform: publicRouteSecurity,
    });

    app.after(() => {
      if (!uiEnabled) return;

      const uiOpts: FastifySwaggerUiOptions = {
        routePrefix: "/docs",
        uiConfig: { docExpansion: "list", deepLinking: true },
        transformSpecificationClone: true,
        transformSpecification: (spec, req, reply) => {
          reply.header("vary", mergeVary(reply.getHeader("vary")));
          reply.header("cache-control", SPEC_CACHE_CONTROL);
          // host and protocol honour trustProxy: a direct client cannot pick the server URL
          const url = req.host ? `${req.protocol}://${req.host}` : baseUrl;
          return withServers(spec as Readonly<Record<string, unknown>>, url);
        },
      };

      if (isProd) uiOpts.staticCSP = true;

      app.register(swaggerUi, uiOpts);
    });

    app.log.info("Swagger plugin registered");
  },
  { name: "swagger" },
);
