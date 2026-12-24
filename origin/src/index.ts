import { loadOriginConfig } from "./config";
import { createRedis } from "./redis";
import { startServer } from "./server";
import { closeRedis, createShutdown, installShutdownSignals } from "./shutdown";

const SHUTDOWN_TIMEOUT_MS = 20_000;
const log = (message: string, meta?: Record<string, unknown>) =>
  console.error(message, meta ?? {});

const config = loadOriginConfig();
const redis = createRedis(config.redisUrl);
const server = startServer({ config, redis });

console.log(`HLS origin listening on ${server.hostname}:${server.port}`);

let serverDrain: Promise<void> | null = null;
const beginServerDrain = (): Promise<void> => {
  if (!serverDrain) {
    try {
      // false waits for in-flight responses instead of closing their sockets.
      serverDrain = Promise.resolve(server.stop(false));
    } catch (error) {
      serverDrain = Promise.reject(error);
    }
    serverDrain.catch(() => {});
  }
  return serverDrain;
};

const forceExit = (code: number) => process.exit(code);

const shutdown = createShutdown({
  timeoutMs: SHUTDOWN_TIMEOUT_MS,
  log,
  onStart: () => {
    void beginServerDrain().catch(() => {});
  },
  onTimeout: () => {
    try {
      server.stop(true);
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
    { name: "http", run: beginServerDrain },
    { name: "redis", run: () => closeRedis(redis) },
  ],
});

installShutdownSignals({ shutdown, log, forceExit });
