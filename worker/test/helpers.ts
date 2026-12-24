import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWorkerConfig, type WorkerConfig } from "../src/config";
import type { Logger, LogMeta } from "../src/logger";

export function baseConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  const base = loadWorkerConfig({
    REDIS_URL: "redis://127.0.0.1:6379",
    WORKER_HOOK_SECRET: "test-worker-hook-secret-0123456789abcdef",
  });
  return { ...base, workerId: "test-worker", ...overrides };
}

export type LogEntry = {
  level: "info" | "warn" | "error";
  message: string;
  meta: LogMeta;
};

export function recordingLogger(): Logger & { entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const push =
    (level: LogEntry["level"]) =>
    (message: string, meta: LogMeta = {}) => {
      entries.push({ level, message, meta });
    };
  return {
    entries,
    info: push("info"),
    warn: push("warn"),
    error: push("error"),
  };
}

export async function makeTempDir(prefix = "streaming-worker-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function cleanupTempDir(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function waitFor(
  check: () => boolean | Promise<boolean>,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 2000;
  const intervalMs = options.intervalMs ?? 10;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("condition was not met before timeout");
}
