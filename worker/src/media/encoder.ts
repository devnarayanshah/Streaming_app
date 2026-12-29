import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type Redis from "ioredis";
import { AbortError, abortableDelay, type JobControl, type JobStopReason } from "../abort";
import { publishOutputBinding } from "../bindings";
import type { WorkerConfig } from "../config";
import type { Logger } from "../logger";
import type { LeaseKeeper } from "../lease";
import { buildFfmpegArgs } from "./ffmpeg-args";
import {
  MAX_WORKER_RUN,
  atomicWriteFile,
  ensureSessionRunDirs,
  isErrno,
  listRunDirs,
  masterPlaylistPath,
  readTextIfExists,
  sessionDir,
  variantDir,
} from "./files";
import type { Rendition } from "./ladder";
import {
  buildMasterPlaylist,
  isVariantPlaylistPlayable,
  parseVariantPlaylist,
} from "./playlist";
import type { SourceInfo } from "./probe";
import {
  FfmpegProgressParser,
  type FfmpegProgressSnapshot,
} from "./progress";
import { redactSecrets, tailText } from "../redact";

export type EncoderProcessErrorDetails = {
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  diagnostic?: string;
};

export class EncoderProcessError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: EncoderProcessErrorDetails = {},
  ) {
    super(message);
    this.name = "EncoderProcessError";
  }
}

export type FfmpegRunOptions = {
  ffmpegPath: string;
  args: string[];
  secrets: string[];
  signal: AbortSignal;
  onProgress?: (snapshot: FfmpegProgressSnapshot) => void;
  stopTimeoutMs?: number;
};

export function runFfmpegProcess(options: FfmpegRunOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    if (options.signal.aborted) {
      reject(new AbortError());
      return;
    }

    const child = spawn(options.ffmpegPath, options.args, {
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    let settled = false;
    let aborted = false;
    let stopping = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let stderrTail = "";
    const parser = new FfmpegProgressParser();

    const killProcess = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      if (process.platform !== "win32") {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // Fall back to the direct process if the group is already gone.
        }
      }
      try {
        child.kill(signal);
      } catch {
        // Process already exited.
      }
    };

    const requestStop = () => {
      if (stopping) return;
      stopping = true;
      killProcess("SIGTERM");
      killTimer = setTimeout(() => {
        if (!settled) killProcess("SIGKILL");
      }, options.stopTimeoutMs ?? 3000);
      killTimer.unref?.();
    };

    const onAbort = () => {
      aborted = true;
      requestStop();
    };
    options.signal.addEventListener("abort", onAbort, { once: true });

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      options.signal.removeEventListener("abort", onAbort);
      fn();
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      for (const snapshot of parser.push(chunk.toString("utf8"))) {
        options.onProgress?.(snapshot);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = tailText(stderrTail + chunk.toString("utf8"), 4096);
    });
    child.on("error", (error) => {
      finish(() =>
        reject(
          new EncoderProcessError(
            "ffmpeg_spawn_failed",
            "Failed to start FFmpeg",
            { diagnostic: redactSecrets(error.message, options.secrets) },
          ),
        ),
      );
    });
    child.on("close", (code, closeSignal) => {
      for (const snapshot of parser.flush()) {
        options.onProgress?.(snapshot);
      }
      if (aborted || options.signal.aborted) {
        finish(() => reject(new AbortError()));
        return;
      }
      if (code === 0) {
        finish(() => resolve());
        return;
      }
      finish(() =>
        reject(
          new EncoderProcessError(
            closeSignal ? "ffmpeg_signal" : "ffmpeg_exit",
            closeSignal
              ? "FFmpeg was terminated by a signal"
              : "FFmpeg exited with an error",
            {
              exitCode: code,
              signal: closeSignal,
              diagnostic: redactSecrets(stderrTail, options.secrets),
            },
          ),
        ),
      );
    });
  });
}

export function computeRestartDelayMs(
  failures: number,
  baseMs: number,
  maxMs: number,
): number {
  if (failures < 1) return 0;
  return Math.min(maxMs, baseMs * 2 ** (failures - 1));
}

export type EncodeSessionResult =
  | {
      kind: "aborted";
      reason: JobStopReason;
      runs: number;
      lastPublishedRun: number | null;
    }
  | {
      kind: "failed";
      failures: number;
      maxRestarts: number;
      lastPublishedRun: number | null;
    };

// Retry failed binding refreshes quickly with bounded backoff instead of
// waiting a full refresh interval, which could let the binding expire.
const BINDING_REFRESH_RETRY_MIN_MS = 1000;
const BINDING_REFRESH_RETRY_MAX_MS = 30_000;

export type EncoderSupervisorDeps = {
  config: WorkerConfig;
  redis: Redis;
  leaseKeeper: LeaseKeeper;
  control: JobControl;
  logger: Logger;
  inputUrl: string;
  source: SourceInfo;
  renditions: Rendition[];
  sweeper: { ensureDiskSpace(): Promise<{ ok: boolean; freeBytes: number }> };
  runFfmpeg?: typeof runFfmpegProcess;
  stopTimeoutMs?: number;
  now?: () => number;
};

type ExecuteRunOutcome =
  | { kind: "aborted" }
  | { kind: "failed"; error: EncoderProcessError };

export async function superviseEncoding(
  deps: EncoderSupervisorDeps,
): Promise<EncodeSessionResult> {
  const { config, control, logger, leaseKeeper } = deps;
  const lease = leaseKeeper.lease;
  const sessionId = lease.sessionId;
  const attempt = lease.attempt;

  let runs: Awaited<ReturnType<typeof listRunDirs>>;
  try {
    runs = await listRunDirs(sessionDir(config.hlsRoot, sessionId));
  } catch (error) {
    if (isErrno(error, "ENOENT")) runs = [];
    else throw error;
  }
  let maxRun = runs.reduce((highest, run) => Math.max(highest, run.run), 0);
  let failures = 0;
  let lastPublishedRun: number | null = null;
  let nextBindingRefreshAt = 0;
  let bindingRetryDelayMs = BINDING_REFRESH_RETRY_MIN_MS;
  let runCount = 0;
  const now = deps.now ?? Date.now;
  // Refresh the output binding well before its TTL expires so a long-running
  // session does not lose the worker output binding in Redis.
  const outputRefreshIntervalMs = Math.max(
    1000,
    Math.floor((config.outputTtlSeconds * 1000) / 3),
  );

  const markBindingRefreshed = () => {
    nextBindingRefreshAt = now() + outputRefreshIntervalMs;
    bindingRetryDelayMs = BINDING_REFRESH_RETRY_MIN_MS;
  };

  const scheduleBindingRefreshRetry = () => {
    const delay = Math.min(outputRefreshIntervalMs, bindingRetryDelayMs);
    nextBindingRefreshAt = now() + delay;
    bindingRetryDelayMs = Math.min(
      BINDING_REFRESH_RETRY_MAX_MS,
      bindingRetryDelayMs * 2,
    );
  };

  const executeRun = async (run: number): Promise<ExecuteRunOutcome> => {
    const runPath = join(sessionDir(config.hlsRoot, sessionId), String(run));
    const args = buildFfmpegArgs({
      inputUrl: deps.inputUrl,
      source: deps.source,
      renditions: deps.renditions,
      runDir: runPath,
      segmentDurationSeconds: config.hlsSegmentDurationSeconds,
      playlistSize: config.hlsPlaylistSize,
    });

    const pollStop = new AbortController();
    const onControlAbort = () => pollStop.abort();
    control.signal.addEventListener("abort", onControlAbort, { once: true });

    const ready = new Set<number>();
    let lastPublishedSignature = "";
    let lastProgressLogAt = 0;

    const publishMaster = async (
      signature: string,
      readySet: Set<number>,
    ): Promise<void> => {
      const fresh = await leaseKeeper.ensureFreshForPublish();
      if (!fresh || pollStop.signal.aborted || control.signal.aborted) return;

      let content: string;
      try {
        content = buildMasterPlaylist({
          run,
          renditions: deps.renditions,
          readyVariants: readySet,
        });
      } catch (error) {
        logger.warn("master playlist build failed", {
          sessionId,
          attempt,
          run,
          errorName: error instanceof Error ? error.name : "unknown",
        });
        return;
      }

      try {
        await atomicWriteFile(
          masterPlaylistPath(config.hlsRoot, sessionId),
          content,
        );
      } catch (error) {
        logger.warn("master playlist write failed; will retry", {
          sessionId,
          attempt,
          run,
          errorName: error instanceof Error ? error.name : "unknown",
        });
        return;
      }

      try {
        const bound = await publishOutputBinding(deps.redis, {
          sessionId,
          run,
          attempt,
          workerId: lease.workerId,
          fence: lease.fence,
          ttlSeconds: config.outputTtlSeconds,
        });
        if (!bound) {
          logger.warn("output binding rejected; worker no longer owns lease", {
            sessionId,
            attempt,
            run,
            fence: lease.fence,
          });
          control.abort("lease_lost");
          return;
        }
      } catch (error) {
        logger.warn("output binding publish failed; will retry", {
          sessionId,
          attempt,
          run,
          errorName: error instanceof Error ? error.name : "unknown",
        });
        return;
      }

      lastPublishedSignature = signature;
      lastPublishedRun = run;
      markBindingRefreshed();
      logger.info("master playlist published", {
        sessionId,
        attempt,
        run,
        variants: [...readySet].sort((a, b) => a - b),
      });
    };

    const refreshOutputBinding = async (): Promise<void> => {
      const runToKeep = lastPublishedRun;
      if (runToKeep === null) return;
      if (now() < nextBindingRefreshAt) return;

      const fresh = await leaseKeeper.ensureFreshForPublish();
      if (!fresh || pollStop.signal.aborted || control.signal.aborted) {
        if (!pollStop.signal.aborted && !control.signal.aborted) {
          scheduleBindingRefreshRetry();
        }
        return;
      }

      try {
        const bound = await publishOutputBinding(deps.redis, {
          sessionId,
          run: runToKeep,
          attempt,
          workerId: lease.workerId,
          fence: lease.fence,
          ttlSeconds: config.outputTtlSeconds,
        });
        if (!bound) {
          logger.warn("output binding refresh rejected; worker no longer owns lease", {
            sessionId,
            attempt,
            run: runToKeep,
            fence: lease.fence,
          });
          control.abort("lease_lost");
          return;
        }
        markBindingRefreshed();
      } catch (error) {
        logger.warn("output binding refresh failed; will retry", {
          sessionId,
          attempt,
          run: runToKeep,
          errorName: error instanceof Error ? error.name : "unknown",
        });
        scheduleBindingRefreshRetry();
      }
    };

    const pollPromise = (async () => {
      let needsRefresh = true;
      while (!pollStop.signal.aborted && !control.signal.aborted) {
        if (needsRefresh) {
          needsRefresh = false;
          for (const rendition of deps.renditions) {
            if (ready.has(rendition.index)) continue;
            const vDir = variantDir(
              config.hlsRoot,
              sessionId,
              run,
              rendition.index,
            );
            const playlistText = await readTextIfExists(
              join(vDir, "index.m3u8"),
            ).catch(() => null);
            if (!playlistText) continue;
            const playlist = parseVariantPlaylist(playlistText);
            if (!playlist) continue;
            const playable = isVariantPlaylistPlayable(playlist, (uri) =>
              existsSync(join(vDir, uri)),
            );
            if (playable) {
              ready.add(rendition.index);
              logger.info("variant ready", {
                sessionId,
                attempt,
                run,
                variantIndex: rendition.index,
                name: rendition.name,
              });
            }
          }
        }

        const signature = [...ready].sort((a, b) => a - b).join(",");
        if (signature && signature !== lastPublishedSignature) {
          try {
            await publishMaster(signature, ready);
          } catch (error) {
            if (!(error instanceof AbortError) && !control.signal.aborted) {
              logger.warn("master publication tick failed", {
                sessionId,
                attempt,
                run,
                errorName: error instanceof Error ? error.name : "unknown",
              });
            }
            needsRefresh = true;
          }
        }

        await refreshOutputBinding();

        try {
          await abortableDelay(config.playlistPollIntervalMs, pollStop.signal);
          // Re-check unready variants every tick until they appear, but
          // avoid re-reading already-ready playlists.
          if (ready.size < deps.renditions.length) needsRefresh = true;
        } catch (error) {
          if (error instanceof AbortError) break;
          throw error;
        }
      }
    })().catch((error) => {
      if (!(error instanceof AbortError) && !control.signal.aborted) {
        logger.warn("playlist poller stopped unexpectedly", {
          sessionId,
          attempt,
          run,
          errorName: error instanceof Error ? error.name : "unknown",
        });
      }
    });

    const runner = deps.runFfmpeg ?? runFfmpegProcess;
    try {
      await runner({
        ffmpegPath: config.ffmpegPath,
        args,
        secrets: [deps.inputUrl],
        signal: control.signal,
        stopTimeoutMs: deps.stopTimeoutMs,
        onProgress: (snapshot) => {
          const now = Date.now();
          if (now - lastProgressLogAt >= config.progressLogIntervalMs) {
            lastProgressLogAt = now;
            logger.info("encoder progress", {
              sessionId,
              attempt,
              run,
              frame: snapshot.frame,
              fps: snapshot.fps,
              speed: snapshot.speed,
              bitrateKbps: snapshot.bitrateKbps,
              outTimeMs: snapshot.outTimeMs,
              dropFrames: snapshot.dropFrames,
            });
          }
        },
      });
      return {
        kind: "failed",
        error: new EncoderProcessError(
          "encoder_exited",
          "FFmpeg exited before the session ended",
        ),
      };
    } catch (error) {
      if (error instanceof AbortError || control.signal.aborted) {
        return { kind: "aborted" };
      }
      if (error instanceof EncoderProcessError) {
        return { kind: "failed", error };
      }
      return {
        kind: "failed",
        error: new EncoderProcessError(
          "encoder_process_error",
          "FFmpeg process failed",
          {
            diagnostic: redactSecrets(
              error instanceof Error ? error.message : "unknown",
              [deps.inputUrl],
            ),
          },
        ),
      };
    } finally {
      pollStop.abort();
      control.signal.removeEventListener("abort", onControlAbort);
      await pollPromise;
    }
  };

  while (!control.signal.aborted) {
    const run = maxRun + 1;
    if (run > MAX_WORKER_RUN) {
      logger.error("worker run limit reached for session", {
        sessionId,
        attempt,
        maxRun,
      });
      return {
        kind: "failed",
        failures,
        maxRestarts: config.encoderMaxRestarts,
        lastPublishedRun,
      };
    }

    let diskOk = true;
    try {
      const space = await deps.sweeper.ensureDiskSpace();
      diskOk = space.ok;
      if (!diskOk) {
        logger.warn("insufficient disk space for encoder run", {
          sessionId,
          attempt,
          nextRun: run,
          freeBytes: space.freeBytes,
          minFreeDiskBytes: config.minFreeDiskBytes,
        });
      }
    } catch (error) {
      if (error instanceof AbortError) break;
      diskOk = false;
      logger.warn("disk watermark check failed", {
        sessionId,
        attempt,
        nextRun: run,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }

    if (control.signal.aborted) break;

    let failure: EncoderProcessError | null = null;
    let runStartedAt: number | null = null;
    if (!diskOk) {
      failure = new EncoderProcessError(
        "insufficient_disk",
        "Not enough free disk space to start an encoder run",
      );
    } else {
      try {
        await ensureSessionRunDirs({
          hlsRoot: config.hlsRoot,
          sessionId,
          run,
          variantCount: deps.renditions.length,
        });
      } catch (error) {
        failure = new EncoderProcessError(
          "encoder_setup_failed",
          "Failed to prepare encoder output directory",
          {
            diagnostic: error instanceof Error ? error.name : "unknown",
          },
        );
      }
      if (control.signal.aborted) break;

      if (!failure) {
        maxRun = run;
        runCount += 1;
        runStartedAt = Date.now();
        logger.info("encoder run starting", {
          sessionId,
          attempt,
          run,
          variants: deps.renditions.length,
          source: {
            width: deps.source.video.width,
            height: deps.source.video.height,
            fps: deps.source.video.fps,
            hasAudio: deps.source.audio !== null,
          },
        });
        const outcome = await executeRun(run);
        if (outcome.kind === "aborted") break;
        failure = outcome.error;
      }
    }

    if (control.signal.aborted) break;
    if (!failure) continue;

    const runDurationMs =
      runStartedAt === null ? 0 : Date.now() - runStartedAt;
    const healthy = runStartedAt !== null && runDurationMs >= config.healthyRunMs;
    if (healthy) failures = 0;
    failures += 1;
    logger.warn(
      runStartedAt === null ? "encoder run not started" : "encoder run failed",
      {
        sessionId,
        attempt,
        run,
        code: failure.code,
        exitCode: failure.details.exitCode ?? null,
        signal: failure.details.signal ?? null,
        diagnostic: failure.details.diagnostic ?? null,
        runDurationMs,
        healthyRun: healthy,
        consecutiveFailures: failures,
      },
    );
    if (failures > config.encoderMaxRestarts) {
      logger.error("encoder restart limit reached", {
        sessionId,
        attempt,
        run,
        failures,
        maxRestarts: config.encoderMaxRestarts,
      });
      return {
        kind: "failed",
        failures,
        maxRestarts: config.encoderMaxRestarts,
        lastPublishedRun,
      };
    }
    const delayMs = computeRestartDelayMs(
      failures,
      config.encoderRestartBackoffMs,
      config.encoderRestartMaxBackoffMs,
    );
    logger.warn("restarting encoder in new run directory", {
      sessionId,
      attempt,
      nextRun: runStartedAt === null ? run : run + 1,
      failures,
      maxRestarts: config.encoderMaxRestarts,
      delayMs,
      code: failure.code,
    });
    try {
      await abortableDelay(delayMs, control.signal);
    } catch (error) {
      if (error instanceof AbortError) break;
      throw error;
    }
  }

  return {
    kind: "aborted",
    reason: control.reason ?? "shutdown",
    runs: runCount,
    lastPublishedRun,
  };
}
