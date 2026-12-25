import swagger from "@fastify/swagger";
import swaggerUi, { type FastifySwaggerUiOptions } from "@fastify/swagger-ui";
import type { FastifySchema, RouteOptions } from "fastify";
import fp from "fastify-plugin";
import { docsFlags } from "../config/docs.js";
import { deployedVersion } from "../config/version.js";
import { accessCookieName } from "../modules/auth/session.js";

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

/**
 * Swagger UI's own CSP (`staticCSP`) with inline styles allowed: the UI sets `style` attributes
 * from its script, which the strict policy blocks. Scripts stay without 'unsafe-inline'.
 */
export function allowInlineStyle(csp: string): string {
  return csp
    .split(";")
    .map((directive) => {
      const trimmed = directive.trim();
      if (!trimmed.startsWith("style-src ") || trimmed.includes("'unsafe-inline'"))
        return directive;
      return ` ${trimmed} 'unsafe-inline'`;
    })
    .join(";")
    .trim();
}

function withServers(s: Readonly<Record<string, unknown>>, url: string): Record<string, unknown> {
  return { ...s, servers: [{ url, description: SERVER_DESCRIPTION }] };
}

/** `PUBLIC_URL` without a trailing `/` or path, so paths in the spec do not start with `//`. */
function publicOrigin(publicUrl: string): string {
  const { origin } = new URL(publicUrl);
  // A scheme without an origin (`foo:bar`, allowed by `format: uri` outside production)
  return origin === "null" ? publicUrl : origin;
}

export type SpecServerInput = {
  isProd: boolean;
  publicUrl: string;
  /** `req.host`: honours trustProxy, so it may come from X-Forwarded-Host. Empty when unknown. */
  host: string;
  protocol: string;
};

/**
 * The server URL in the served spec. In production it is always `PUBLIC_URL`: the platform's
 * proxy is trusted and forwards the client's X-Forwarded-Host as it is, so the request's host
 * is the client's choice (ABE-R43). Elsewhere the request's host is used, so a local server on
 * any port documents itself; without one, `PUBLIC_URL`.
 */
export function specServerUrl({ isProd, publicUrl, host, protocol }: SpecServerInput): string {
  if (isProd || !host) return publicOrigin(publicUrl);
  return `${protocol}://${host}`;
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

    // The API's own address (APP_ORIGIN is the web app's): the server URL in production
    const baseUrl = publicOrigin(cfg.PUBLIC_URL);

    await app.register(swagger, {
      openapi: {
        openapi: "3.0.0",
        info: {
          title: "AdTell API",
          version: deployedVersion(cfg),
          description: "AdTell - AdServer Platform API Documentation",
        },
        servers: [{ url: baseUrl, description: SERVER_DESCRIPTION }],
        // Every operation has one of these (a test checks it), so the UI has no «default» group
        tags: [
          { name: "auth", description: "Accounts and sessions (cookies)" },
          { name: "adserver", description: "Bids, line items, ad images and the «Create ad» form" },
          { name: "analytics", description: "Events, stats, CSV export and saved views" },
          { name: "feed", description: "News feed and articles" },
          { name: "health", description: "Liveness checks" },
        ],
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
        // In every environment, so local runs and tests see the policy production sends. It
        // replaces the security-headers CSP for /docs (its onSend hook runs later)
        staticCSP: true,
        transformStaticCSP: allowInlineStyle,
        transformSpecification: (spec, req, reply) => {
          // Also in production, where the URL no longer depends on the request: one code path
          reply.header("vary", mergeVary(reply.getHeader("vary")));
          reply.header("cache-control", SPEC_CACHE_CONTROL);
          const url = specServerUrl({
            isProd,
            publicUrl: cfg.PUBLIC_URL,
            host: req.host,
            protocol: req.protocol,
          });
          return withServers(spec as Readonly<Record<string, unknown>>, url);
        },
      };

      app.register(swaggerUi, uiOpts);
    });

    app.log.info("Swagger plugin registered");
  },
  { name: "swagger" },
);
