import { Elysia } from "elysia";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client";

export function systemRoutes({ db }: { db: Db }) {
  return new Elysia()
    .get("/", () => "Hello Elysia")
    .get("/health", () => ({ status: "ok" }))
    .get("/ready", async ({ status }) => {
      try {
        await db.execute(sql`select 1`);
        return { status: "ok" };
      } catch {
        return status(503, { status: "unavailable" });
      }
    });
}
