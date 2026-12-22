import { buildApp } from "./app";
import { loadConfig } from "./config/env";
import { createDb } from "./db/client";

const config = loadConfig();
const { db, client } = createDb(config.databaseUrl);

const app = buildApp({ db, config }).listen({
  port: config.port,
  hostname: config.host,
});

console.log(
  `🦊 Elysia is running at ${app.server?.hostname}:${app.server?.port} Meow`,
);

const shutdown = async () => {
  await app.stop();
  await client.end();
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
