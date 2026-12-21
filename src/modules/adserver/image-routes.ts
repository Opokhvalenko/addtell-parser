import type { FastifyPluginAsync } from "fastify";

/** The key is a UUID v4 made by the server (`randomUUID`). */
const IMAGE_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type ImageParams = { key: string };

/**
 * Uploaded ad images, served from the database. Public, like any ad image on the web; the
 * random key is the only way to address one. Response headers (sandbox CSP, nosniff, long
 * cache, cross-origin resource policy) are set in security-headers.plugin.ts.
 */
const imageRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Params: ImageParams }>(
    "/creative-images/:key",
    {
      config: { public: true },
      schema: {
        summary: "Uploaded ad image",
        tags: ["adserver"],
        params: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
        response: {
          200: {
            description: "The image bytes (PNG, JPEG, GIF or WebP)",
            type: "string",
            format: "binary",
          },
          404: {
            description: "No image with this key",
            type: "object",
            properties: {
              statusCode: { type: "integer" },
              error: { type: "string" },
              message: { type: "string" },
            },
          },
        },
      },
    },
    async (req, reply) => {
      // A malformed key gets the same answer as an unknown one
      // Exact match only (keys are lower case): one URL per image, one cache entry
      const { key } = req.params;
      if (!IMAGE_KEY.test(key)) throw app.httpErrors.notFound("Image not found");
      const image = await app.prisma.creativeImage.findUnique({
        where: { key },
        select: { mime: true, data: true },
      });
      if (!image) throw app.httpErrors.notFound("Image not found");
      // Prisma returns Bytes as a Uint8Array; Fastify sends a Buffer as raw bytes
      return reply.type(image.mime).send(Buffer.from(image.data));
    },
  );
};

export default imageRoutes;
