import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { PrismaClientKnownRequestError } from "@prisma/client/runtime/library";
import Fastify from "fastify";
import { makeLogger } from "../src/app.js";
import errorHandling from "../src/plugins/error-handling.plugin.js";

const QUERY_SECRET = "query-secret-in-an-error-log";

describe("error log lines", () => {
  test("name the path of the failed request, never its query string", async () => {
    const lines: string[] = [];
    const app = Fastify({
      logger: {
        ...makeLogger(false),
        level: "info",
        stream: { write: (line: string) => void lines.push(line) },
      },
    });
    await app.register(errorHandling);
    app.get("/client", async () => {
      throw Object.assign(new Error("Bad input"), { statusCode: 400 });
    });
    app.get("/server", async () => {
      throw new Error("boom");
    });
    app.get("/upstream", async () => {
      throw Object.assign(new Error("Upstream responded 404"), { statusCode: 502 });
    });
    app.get("/unique", async () => {
      throw new PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "6.19.3",
      });
    });
    try {
      const expected = { "/client": 400, "/server": 500, "/upstream": 502, "/unique": 409 };
      for (const [path, status] of Object.entries(expected)) {
        const res = await app.inject({ url: `${path}?token=${QUERY_SECRET}&x=1` });
        assert.equal(res.statusCode, status, path);
        const line = lines.find((l) => l.includes(`"url":"${path}"`));
        assert.ok(line, `an error line names ${path}`);
      }
      assert.ok(
        lines.every((line) => !line.includes(QUERY_SECRET)),
        "no log line carries the query string",
      );
    } finally {
      await app.close();
    }
  });
});
