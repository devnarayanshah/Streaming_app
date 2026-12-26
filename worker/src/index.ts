import type Redis from "ioredis";
import { AbortError } from "./abort";
import { loadWorkerConfig } from "./config";
import { StreamConsumer } from "./consumer";
import { createJobProcessor } from "./job-runner";
import { createLogger } from "./logger";
import { WorkerApiClient } from "./lease";
import { createBlockingRedis, createCommandRedis } from "./redis";
import { closeRedis, createShutdown, installShutdownSignals } from "./shutdown";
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
  let shutdownRequested = false;
  const forceExit = (code: number) => process.exit(code);
  const shutdownLog = (message: string, meta?: Record<string, unknown>) => {
    if (
      message.includes("failed") ||
      message.includes("errors") ||
      message.includes("timed out") ||
      message.includes("forcing")
    ) {
      log.error(message, meta);
    } else {
      log.info(message, meta);
    }
  };

  const shutdown = createShutdown({
    timeoutMs: SHUTDOWN_TIMEOUT_MS,
    log: shutdownLog,
    onStart: () => {
      shutdownController.abort();
      consumer.stop();
    },
    onTimeout: () => {
      try {
        commandRedis.disconnect();
      } catch {
        // Connection already closed.
      }
      try {
        blockingRedis.disconnect();
      } catch {
        // Connection already closed.
      }
    },
    setExitCode: (code) => {
      process.exitCode = code;
    },
    forceExit,
    steps: [
      {
        name: "consumer",
        run: async () => {
          if (consumerRun) await consumerRun.catch(() => {});
        },
      },
      { name: "sweeper", run: () => sweeper.stop() },
      {
        name: "redis",
        run: async () => {
          await Promise.all([
            closeRedis(commandRedis),
            closeRedis(blockingRedis),
          ]);
        },
      },
    ],
  });

  const requestShutdown = (reason: string) => {
    shutdownRequested = true;
    return shutdown(reason);
  };

  installShutdownSignals({
    shutdown: requestShutdown,
    log: shutdownLog,
    forceExit,
  });

  let exitCode = 0;
  try {
    await Promise.all([
      waitForReady(commandRedis, shutdownController.signal),
      waitForReady(blockingRedis, shutdownController.signal),
    ]);
    if (shutdownController.signal.aborted) {
      await requestShutdown("signal");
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
    if (!shutdownRequested) {
      log.warn("job consumer exited unexpectedly");
      exitCode = 1;
    }
  } catch (error) {
    if (error instanceof AbortError) {
      if (shutdownRequested) await requestShutdown("shutdown");
      return;
    }
    log.error("worker failed", {
      errorName: error instanceof Error ? error.name : "unknown",
    });
    exitCode = 1;
  } finally {
    if (!shutdownRequested) {
      await requestShutdown("exit");
    }
  }

  if (exitCode !== 0) process.exitCode = exitCode;
}

if (import.meta.main) {
  void main();
}
