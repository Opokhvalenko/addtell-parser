/**
 * Child process of `redis-plugin.test.ts`: builds an app with the Redis plugin on the test Redis,
 * closes it and prints the client's status. It must then exit by itself: an open socket or timer
 * left by the plugin would keep it alive until the parent kills it.
 */
import Fastify from "fastify";
import configPlugin, { loadConfig } from "../../src/config/index.js";
import redisPlugin from "../../src/plugins/redis.plugin.js";
import { REDIS_TEST_URL } from "../redis-test-url.js";

const app = Fastify({ logger: false });
await app.register(configPlugin, { config: { ...loadConfig(), REDIS_URL: REDIS_TEST_URL } });
await app.register(redisPlugin);
await app.ready();
const client = app.redis;
if (client?.status !== "ready") throw new Error(`not ready: ${String(client?.status)}`);
await client.set("adtell:test:close-child", "1", "PX", 10_000);
await app.close();
process.stdout.write(`status=${client.status}\n`);
