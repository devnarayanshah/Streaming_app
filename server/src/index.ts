import { buildApp, MAX_REQUEST_BODY_BYTES } from "./app";
import { loadConfig } from "./config/env";
import { createDb } from "./db/client";
import { startReconciler, type ReconcilerHandle } from "./ingest/reconciler";
import { createMediaApi } from "./media/client";
import { RedisReconcilerLock } from "./media/lock";
import { RedisMediaOutputStore } from "./media/redis-output-store";
import { RedisMediaProgressStore } from "./media/redis-progress-store";
import { RedisMediaStore } from "./media/redis-store";
import { startOutboxDispatcher, type OutboxDispatcherHandle } from "./outbox/dispatcher";
import { DrizzleOutboxStore } from "./outbox/drizzle-store";
import { RedisJobPublisher } from "./outbox/redis-publisher";
import { createRedis } from "./redis/client";
import { startRetentionCleanup, type RetentionCleanupHandle } from "./retention/cleanup";
import { DrizzleRetentionStore } from "./retention/store";
import { RedisWorkerLeaseStore } from "./workers/lease";
import { RedisViewerPresenceStore } from "./streams/presence";
import { closeRedis, createShutdown, installShutdownSignals } from "./shutdown";

const SHUTDOWN_TIMEOUT_MS = 20_000;
const log = (message: string, meta?: Record<string, unknown>) =>
  console.error(message, meta ?? {});

const config = loadConfig();
const { db, client } = createDb(config.databaseUrl);
const redis = createRedis(config.redisUrl);
const mediaStore = new RedisMediaStore(redis);
const mediaOutputStore = new RedisMediaOutputStore(redis);
const mediaProgressStore = new RedisMediaProgressStore(redis);
const mediaApi = createMediaApi(config.mediaApiUrl);
const workerLeaseStore = new RedisWorkerLeaseStore(redis);
const viewerPresenceStore = new RedisViewerPresenceStore(redis);

const app = buildApp({
  db,
  config,
  mediaStore,
  mediaOutputStore,
  workerLeaseStore,
  viewerPresenceStore,
}).listen({
  port: config.port,
  hostname: config.host,
  maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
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
      mediaProgressStore,
      publisherKicker: mediaApi,
      workerLeaseStore,
      lock: new RedisReconcilerLock(redis, `reconciler:stream-sessions:${config.mediaNodeId}`),
      intervalMs: config.reconcilerIntervalMs,
      reconnectGraceMs: config.reconnectGraceMs,
      ingestIdleTimeoutMs: config.ingestIdleTimeoutMs,
      workerLeaseTtlMs: config.workerLeaseTtlMs,
      workerLeaseGraceMs: config.workerLeaseGraceMs,
      log,
    })
  : null;

const outboxDispatcher: OutboxDispatcherHandle | null = config.runOutboxDispatcher
  ? startOutboxDispatcher({
      store: new DrizzleOutboxStore(db),
      publisher: new RedisJobPublisher(redis),
      intervalMs: config.outboxIntervalMs,
      log,
    })
  : null;

const retentionCleanup: RetentionCleanupHandle | null = config.runRetentionCleanup
  ? startRetentionCleanup({
      store: new DrizzleRetentionStore(db),
      intervalMs: config.retentionCleanupIntervalMs,
      webhookEventRetentionMs: config.webhookEventRetentionMs,
      outboxRetentionMs: config.outboxRetentionMs,
      log,
    })
  : null;

let httpDrain: Promise<unknown> | null = null;
const beginHttpDrain = async (): Promise<void> => {
  let drain = httpDrain;
  if (!drain) {
    try {
      drain = Promise.resolve(app.stop());
    } catch (error) {
      drain = Promise.reject(error);
    }
    httpDrain = drain;
    // The drain promise is awaited by the shutdown step; attach a handler now
    // so an early rejection is not reported as unhandled while other steps run.
    drain.catch(() => {});
  }
  await drain;
};

const forceExit = (code: number) => process.exit(code);

const shutdown = createShutdown({
  timeoutMs: SHUTDOWN_TIMEOUT_MS,
  log,
  onStart: () => {
    // Stop accepting new HTTP connections immediately; active requests drain
    // while the background loops finish their current work.
    void beginHttpDrain().catch(() => {});
  },
  onTimeout: () => {
    try {
      void Promise.resolve(app.stop(true)).catch(() => {});
    } catch {
      // Server may already be stopped.
    }
    try {
      redis.disconnect();
    } catch {
      // Connection already closed.
    }
  },
  setExitCode: (code) => {
    process.exitCode = code;
  },
  forceExit,
  steps: [
    { name: "reconciler", run: () => reconciler?.stop() },
    { name: "outbox", run: () => outboxDispatcher?.stop() },
    { name: "retention", run: () => retentionCleanup?.stop() },
    { name: "http", run: beginHttpDrain },
    { name: "redis", run: () => closeRedis(redis) },
    { name: "postgres", run: () => client.end() },
  ],
});

installShutdownSignals({ shutdown, log, forceExit });
