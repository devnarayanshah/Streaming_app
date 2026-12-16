import { Elysia } from "elysia";
import { sql } from "drizzle-orm";
import { loadConfig } from "./config";
import { createDb } from "./db/client";

const config = loadConfig();
const { db, client } = createDb(config.databaseUrl);

const app = new Elysia()
  .get("/", () => "Hello Elysia")
  .get("/health", () => ({ status: "ok" }))
  .get("/ready", async ({ status }) => {
    try {
      await db.execute(sql`select 1`);
      return { status: "ok" };
    } catch {
      return status(503, { status: "unavailable" });
    }
  })
  .listen({ port: config.port, hostname: config.host });

console.log(
  `🦊 Elysia is running at ${app.server?.hostname}:${app.server?.port} Meow`,
);

const shutdown = async () => {
  await app.stop();
  await client.end();
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
