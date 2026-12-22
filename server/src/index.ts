import { buildApp } from "./app";
import { loadConfig } from "./config/env";
import { createDb } from "./db/client";
import { startReconciler, type ReconcilerHandle } from "./ingest/reconciler";
import { createMediaApi } from "./media/client";
import { RedisReconcilerLock } from "./media/lock";
import { RedisMediaStore } from "./media/redis-store";
import { createRedis } from "./redis/client";

const config = loadConfig();
const { db, client } = createDb(config.databaseUrl);
const redis = createRedis(config.redisUrl);
const mediaStore = new RedisMediaStore(redis);
const mediaApi = createMediaApi(config.mediaApiUrl);

const app = buildApp({ db, config, mediaStore }).listen({
  port: config.port,
  hostname: config.host,
});

console.log(
  `🦊 Elysia is running at ${app.server?.hostname}:${app.server?.port} Meow`,
);

const reconciler: ReconcilerHandle | null = config.runReconciler
  ? startReconciler({
      db,
      nodeId: config.mediaNodeId,
      mediaStore,
      mediaApi,
      lock: new RedisReconcilerLock(redis, `reconciler:stream-sessions:${config.mediaNodeId}`),
      intervalMs: config.reconcilerIntervalMs,
      log: (message, meta) => console.error(message, meta ?? {}),
    })
  : null;

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  await reconciler?.stop();
  await app.stop();
  await redis.quit().catch(() => redis.disconnect());
  await client.end();
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
