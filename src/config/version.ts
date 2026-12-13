import type { Config } from "./schema.js";

const SHORT_SHA_LENGTH = 7;

/** The deployed commit as a short SHA (Render sets `RENDER_GIT_COMMIT`); "dev" anywhere else. */
export function deployedVersion(config: Pick<Config, "RENDER_GIT_COMMIT">): string {
  return config.RENDER_GIT_COMMIT?.slice(0, SHORT_SHA_LENGTH) || "dev";
}
