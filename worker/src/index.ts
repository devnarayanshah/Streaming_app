import type Redis from "ioredis";
import { AbortError } from "./abort";
import { loadWorkerConfig } from "./config";
import { StreamConsumer } from "./consumer";
import { createJobProcessor } from "./job-runner";
import { createLogger } from "./logger";
import { WorkerApiClient } from "./lease";
import { createBlockingRedis, createCommandRedis } from "./redis";
import { OutputSweeper } from "./sweeper";

const SHUTDOWN_TIMEOUT_MS = 20_000;

function waitForReady(client: Redis, signal: AbortSignal): Promise<void> {
  if (client.status === "ready") return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new AbortError());
      return;
    }
    const cleanup = () => {
      client.off("ready", onReady);
      signal.removeEventListener("abort", onAbort);
    };
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(new AbortError());
    };
    client.once("ready", onReady);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isRedisEnded(client: Redis): boolean {
  return (client.status as string) === "end";
}

async function closeRedis(client: Redis): Promise<void> {
  if (isRedisEnded(client)) return;
  try {
    await Promise.race([
      client.quit().catch(() => {}),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (!isRedisEnded(client)) {
      try {
        client.disconnect();
      } catch {
        // Connection already closed.
      }
    }
  }
}

export async function main(): Promise<void> {
  const config = loadWorkerConfig();
  const log = createLogger("worker");
  const shutdownController = new AbortController();

  const commandRedis = createCommandRedis(config.redisUrl);
  const blockingRedis = createBlockingRedis(config.redisUrl);

  const api = new WorkerApiClient({
    baseUrl: config.workerApiUrl,
    secret: config.workerHookSecret,
  });
  const sweeper = new OutputSweeper({
    redis: commandRedis,
    config,
    log,
  });
  const processJob = createJobProcessor({
    redis: commandRedis,
    config,
    log,
    api,
    sweeper,
  });
  const consumer = new StreamConsumer({
    command: commandRedis,
    blocking: blockingRedis,
    workerId: config.workerId,
    processJob,
    log,
    blockMs: config.consumerBlockMs,
    reclaimMinIdleMs: config.reclaimMinIdleMs,
  });

  let consumerRun: Promise<void> | null = null;
  let shutdownPromise: Promise<void> | null = null;

  const shutdown = (reason: string): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      log.info("worker shutting down", { reason });
      const forceTimer = setTimeout(() => {
        log.error("worker shutdown timed out; forcing exit");
        process.exit(1);
      }, SHUTDOWN_TIMEOUT_MS);
      forceTimer.unref?.();
      shutdownController.abort();
      consumer.stop();
      if (consumerRun) {
        await consumerRun.catch(() => {});
      }
      await sweeper.stop();
      await Promise.all([closeRedis(commandRedis), closeRedis(blockingRedis)]);
      clearTimeout(forceTimer);
      log.info("worker stopped", { reason });
    })();
    return shutdownPromise;
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  let exitCode = 0;
  try {
    await Promise.all([
      waitForReady(commandRedis, shutdownController.signal),
      waitForReady(blockingRedis, shutdownController.signal),
    ]);
    if (shutdownController.signal.aborted) {
      await shutdown("signal");
      return;
    }

    log.info("worker starting", {
      workerId: config.workerId,
      hlsRoot: config.hlsRoot,
      apiUrl: config.workerApiUrl,
      leaseTtlMs: config.workerLeaseTtlMs,
      encoderMaxRestarts: config.encoderMaxRestarts,
      sweeperIntervalMs: config.sweeperIntervalMs,
    });

    sweeper.start();
    consumerRun = consumer.run();
    await consumerRun;
    if (!shutdownPromise) {
      log.warn("job consumer exited unexpectedly");
      exitCode = 1;
    }
  } catch (error) {
    if (error instanceof AbortError) {
      if (shutdownPromise) await shutdownPromise;
      return;
    }
    log.error("worker failed", {
      errorName: error instanceof Error ? error.name : "unknown",
    });
    exitCode = 1;
  } finally {
    if (!shutdownPromise) {
      await shutdown("exit");
    }
  }

  if (exitCode !== 0) process.exitCode = exitCode;
}

if (import.meta.main) {
  void main();
}
