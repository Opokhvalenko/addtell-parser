const SHORT_SHA_LENGTH = 7;

/** The deployed commit as a short SHA (Render sets `RENDER_GIT_COMMIT`); "dev" anywhere else. */
// A plain shape, not `Config`: telemetry calls this with the raw env before the config is read
export function deployedVersion(config: { RENDER_GIT_COMMIT?: string | undefined }): string {
  return config.RENDER_GIT_COMMIT?.slice(0, SHORT_SHA_LENGTH) || "dev";
}
