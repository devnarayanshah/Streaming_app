import { migrate } from "drizzle-orm/postgres-js/migrator";
import { loadConfig } from "../config/env";
import { createDb } from "../db/client";

const config = loadConfig();
const { db, client } = createDb(config.databaseUrl, { max: 1 });

try {
  await migrate(db, { migrationsFolder: "./migrations" });
  console.log("migrations applied");
} finally {
  await client.end();
}
