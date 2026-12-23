function isTrue(v: unknown): boolean {
  return String(v).toLowerCase() === "true";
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

/**
 * Refuses a production start that serves the API docs without the API's https URL: in
 * production the spec's server URL is `PUBLIC_URL`, never the request's host (ABE-R43), so the
 * default `http://localhost:3000` would send «Try it out» to the visitor's own machine.
 */
export function checkDocsConfig(config: DocsConfig & { PUBLIC_URL?: string }): void {
  if (config.NODE_ENV !== "production" || !docsFlags(config).ui) return;
  let protocol = "";
  try {
    protocol = new URL(config.PUBLIC_URL ?? "").protocol;
  } catch {
    // Reported below; URL's own error would repeat the whole value
  }
  if (protocol !== "https:") {
    throw new Error(
      "PUBLIC_URL must be the API's https URL in production while the API docs are on",
    );
  }
}
