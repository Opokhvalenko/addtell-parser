import { PrismaClient } from "@prisma/client";
import fp from "fastify-plugin";
export default fp(
  async (fastify) => {
    const env = fastify.config?.NODE_ENV ?? "development";
    // Every query with its data only while developing: in tests (and CI) that output buries the
    // results, and a large write prints its whole payload
    const isDev = env === "development";
    const prisma = new PrismaClient({
      log: isDev ? ["query", "info", "warn", "error"] : ["warn", "error"],
    });
    try {
      await prisma.$connect();
      fastify.log.info("Prisma connected");
    } catch (err) {
      fastify.log.error({ err }, "Prisma connect failed");
      throw err;
    }
    fastify.decorate("prisma", prisma);
    fastify.addHook("onClose", async (app) => {
      try {
        await app.prisma.$disconnect();
        fastify.log.info("Prisma disconnected");
      } catch (err) {
        fastify.log.error({ err }, "Prisma disconnect failed");
      }
    });
  },
  { name: "prisma" },
);
