import envSchema from "env-schema";
import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";

import type { AjvLike } from "../plugins/ajv-formats.plugin.js";
import { ajvFormatsPlugin } from "../plugins/ajv-formats.plugin.js";

import { assertDemoIsNotOperator } from "./accounts.js";
import { checkAnalyticsConfig } from "./analytics.js";
import { checkDatabaseConfig } from "./database.js";
import { checkDocsConfig } from "./docs.js";
import { checkRedisConfig } from "./redis.js";
import type { Config } from "./schema.js";
import { EnvSchema } from "./schema.js";

declare module "fastify" {
  interface FastifyInstance {
    config: Config;
  }
}

/**
 * Validates the environment (`.env` first, without overriding variables already set) against
 * `EnvSchema`. Called before Fastify is created: logger and trust-proxy options are fixed at
 * construction, so they must come from the same validated values as everything else.
 */
export function loadConfig(): Config {
  const config = loadEnvKeys<Config>(EnvSchema.properties, EnvSchema.required);
  checkDatabaseConfig(config);
  assertDemoIsNotOperator(config);
  checkAnalyticsConfig(config);
  checkRedisConfig(config);
  checkDocsConfig(config);
  return config;
}

type EnvProperties = typeof EnvSchema.properties;

/**
 * Validates only `keys` of `EnvSchema` (same rules, defaults and `.env` loading as the server).
 * For scripts that must not demand the server's secrets.
 */
export function loadConfigKeys<K extends keyof EnvProperties>(keys: readonly K[]): Pick<Config, K> {
  const properties = Object.fromEntries(keys.map((key) => [key, EnvSchema.properties[key]]));
  return loadEnvKeys<Pick<Config, K>>(properties, []);
}

/** `T` is the validated shape: the schema built from `properties` and `required` defines it. */
function loadEnvKeys<T>(properties: Partial<EnvProperties>, required: readonly string[]): T {
  return envSchema<T>({
    schema: { ...EnvSchema, properties, required: [...required] },
    // quiet: dotenv 16.6 otherwise prints an "injected env ... tip" line to stdout on every load
    dotenv: { quiet: true },
    data: process.env,
    ajv: {
      customOptions(ajv) {
        const formatted = ajv as AjvLike;
        ajvFormatsPlugin(formatted);
        formatted.opts.allErrors = true;
        formatted.opts.coerceTypes = true;
        formatted.opts.useDefaults = true;
        formatted.opts.removeAdditional = "all";
        return formatted;
      },
    },
  });
}

type ConfigPluginOptions = { config?: Config };

/** Decorates `app.config` with the given config, or loads one from the environment. */
const configPlugin: FastifyPluginAsync<ConfigPluginOptions> = async (app, opts) => {
  app.decorate("config", opts.config ?? loadConfig());
};

export default fp(configPlugin, { name: "config-plugin" });
