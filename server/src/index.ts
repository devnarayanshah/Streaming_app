import { buildApp } from "./app";
import { loadConfig } from "./config/env";
import { createDb } from "./db/client";
import { startReconciler, type ReconcilerHandle } from "./ingest/reconciler";
import { createMediaApi } from "./media/client";
import { RedisReconcilerLock } from "./media/lock";
import { RedisMediaOutputStore } from "./media/redis-output-store";
import { RedisMediaStore } from "./media/redis-store";
import { startOutboxDispatcher, type OutboxDispatcherHandle } from "./outbox/dispatcher";
import { DrizzleOutboxStore } from "./outbox/drizzle-store";
import { RedisJobPublisher } from "./outbox/redis-publisher";
import { createRedis } from "./redis/client";
import { RedisWorkerLeaseStore } from "./workers/lease";

const config = loadConfig();
const { db, client } = createDb(config.databaseUrl);
const redis = createRedis(config.redisUrl);
const mediaStore = new RedisMediaStore(redis);
const mediaOutputStore = new RedisMediaOutputStore(redis);
const mediaApi = createMediaApi(config.mediaApiUrl);
const workerLeaseStore = new RedisWorkerLeaseStore(redis);

const app = buildApp({
  db,
  config,
  mediaStore,
  mediaOutputStore,
  workerLeaseStore,
}).listen({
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
      mediaOutputStore,
      mediaApi,
      lock: new RedisReconcilerLock(redis, `reconciler:stream-sessions:${config.mediaNodeId}`),
      intervalMs: config.reconcilerIntervalMs,
      reconnectGraceMs: config.reconnectGraceMs,
      log: (message, meta) => console.error(message, meta ?? {}),
    })
  : null;

const outboxDispatcher: OutboxDispatcherHandle | null = config.runOutboxDispatcher
  ? startOutboxDispatcher({
      store: new DrizzleOutboxStore(db),
      publisher: new RedisJobPublisher(redis),
      intervalMs: config.outboxIntervalMs,
      log: (message, meta) => console.error(message, meta ?? {}),
    })
  : null;

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  await reconciler?.stop();
  await outboxDispatcher?.stop();
  await app.stop();
  await redis.quit().catch(() => redis.disconnect());
  await client.end();
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
