import type Redis from "ioredis";
import { AbortError, type JobControl } from "./abort";
import {
  buildIngestUrl,
  buildOutputPath,
  deleteOutputBindingIfOwned,
  sessionMediaKey,
  validateMediaPath,
} from "./bindings";
import type { WorkerConfig } from "./config";
import type { JobOutcome, ProcessJob } from "./consumer";
import type { Logger } from "./logger";
import {
  LeaseKeeper,
  acquireLeaseWithRetry,
  type WorkerApiClient,
  type WorkerDegradeReason,
} from "./lease";
import { superviseEncoding } from "./media/encoder";
import { buildLadder } from "./media/ladder";
import {
  PreflightError,
  ProbeProcessError,
  probeWithRetries,
  type SourceInfo,
} from "./media/probe";
import type { OutputSweeper } from "./sweeper";

export type JobRunnerDeps = {
  redis: Redis;
  config: WorkerConfig;
  log: Logger;
  api: Pick<WorkerApiClient, "acquire" | "heartbeat" | "release" | "reportDegraded">;
  sweeper: Pick<OutputSweeper, "ensureDiskSpace">;
  probeSource?: typeof probeWithRetries;
  superviseEncoder?: typeof superviseEncoding;
  now?: () => number;
};

const TERMINAL_LEASE_REJECTIONS = new Set([
  "session_not_found",
  "session_not_active",
  "attempt_mismatch",
]);

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function abortOutcome(control: JobControl): JobOutcome {
  const reason = control.reason ?? "aborted";
  if (reason === "shutdown") {
    return { action: "pending", reason };
  }
  return { action: "ack" };
}

export function createJobProcessor(deps: JobRunnerDeps): ProcessJob {
  const probeSource = deps.probeSource ?? probeWithRetries;
  const supervise = deps.superviseEncoder ?? superviseEncoding;

  return async (job, control) => {
    const { payload } = job;
    const baseMeta = {
      jobId: job.jobId,
      sessionId: payload.sessionId,
      streamId: payload.streamId,
      attempt: payload.attempt,
    };

    let mediaPath: string | null;
    try {
      const raw = await deps.redis.get(sessionMediaKey(payload.sessionId));
      mediaPath = validateMediaPath(raw);
    } catch (error) {
      deps.log.warn("session media binding lookup failed; leaving job pending", {
        ...baseMeta,
        errorName: errorName(error),
      });
      return { action: "pending", reason: "media_lookup_failed" };
    }

    if (!mediaPath) {
      deps.log.warn("session media binding missing; acknowledging job", baseMeta);
      return { action: "ack" };
    }

    if (control.signal.aborted) return abortOutcome(control);

    let inputUrl: string;
    try {
      inputUrl = buildIngestUrl(deps.config.mediaRtspBaseUrl, mediaPath);
    } catch (error) {
      deps.log.warn("invalid session media binding; acknowledging job", {
        ...baseMeta,
        errorName: errorName(error),
      });
      return { action: "ack" };
    }

    const acquired = await acquireLeaseWithRetry({
      client: deps.api,
      sessionId: payload.sessionId,
      attempt: payload.attempt,
      workerId: deps.config.workerId,
      signal: control.signal,
      log: (message, meta) => {
        deps.log.warn(message, { ...baseMeta, ...meta });
      },
    });
    if (acquired.kind === "stopped") {
      return { action: "pending", reason: "shutdown" };
    }
    if (acquired.kind === "rejected") {
      if (acquired.status === 409 && acquired.code === "lease_conflict") {
        deps.log.info("session is leased by another worker; leaving job pending", {
          ...baseMeta,
          status: acquired.status,
          code: acquired.code,
        });
        return { action: "pending", reason: "lease_conflict" };
      }
      if (acquired.code && TERMINAL_LEASE_REJECTIONS.has(acquired.code)) {
        deps.log.warn("worker lease rejected; acknowledging job", {
          ...baseMeta,
          status: acquired.status,
          code: acquired.code,
        });
        return { action: "ack" };
      }
      // Non-terminal rejections (bad/missing secret, validation errors,
      // unknown 4xx) must not silently drop the job; reclaim/retry later.
      deps.log.warn("worker lease rejected; leaving job pending", {
        ...baseMeta,
        status: acquired.status,
        code: acquired.code,
      });
      return { action: "pending", reason: "lease_rejected" };
    }

    const lease = acquired.lease;
    deps.log.info("worker lease acquired", {
      ...baseMeta,
      fence: lease.fence,
      ttlMs: lease.ttlMs,
    });

    const keeper = new LeaseKeeper({
      client: deps.api,
      lease,
      log: deps.log,
      onTerminal: (state) => {
        deps.log.warn("worker lease terminal state", {
          ...baseMeta,
          fence: lease.fence,
          state,
        });
        if (state === "session_ended") control.abort("session_ended");
        else if (state === "lease_lost") control.abort("lease_lost");
        else control.abort("fatal");
      },
      onTransient: (reason, suppressed) => {
        deps.log.warn("lease heartbeat unavailable; continuing", {
          ...baseMeta,
          fence: lease.fence,
          reason,
          suppressed,
        });
      },
    });
    keeper.start();

    // Report only while this worker still holds the lease and the job was not
    // stopped by shutdown, session end, or lease loss. The server verifies the
    // same lease fence, so a stale report cannot mutate a newer lifecycle. The
    // report is best effort: the job still ACKs and releases its lease.
    const reportDegraded = async (reason: WorkerDegradeReason): Promise<void> => {
      if (control.signal.aborted || !keeper.active) return;
      const token = {
        sessionId: lease.sessionId,
        attempt: lease.attempt,
        workerId: lease.workerId,
        fence: lease.fence,
      };
      try {
        const result = await deps.api.reportDegraded(token, reason);
        if (result.kind === "ok") {
          deps.log.warn("reported degraded worker session", {
            ...baseMeta,
            fence: lease.fence,
            reason,
          });
        } else if (result.kind === "transient") {
          deps.log.warn("worker status report unavailable; continuing", {
            ...baseMeta,
            fence: lease.fence,
            reason,
            reportReason: result.reason,
          });
        } else if (result.kind === "lease_lost") {
          deps.log.warn("worker status report rejected; lease lost", {
            ...baseMeta,
            fence: lease.fence,
            reason,
          });
        } else {
          deps.log.warn("worker status report rejected", {
            ...baseMeta,
            fence: lease.fence,
            reason,
            status: result.status,
            code: result.code,
          });
        }
      } catch (error) {
        deps.log.warn("worker status report failed; continuing", {
          ...baseMeta,
          fence: lease.fence,
          reason,
          errorName: errorName(error),
        });
      }
    };

    let outcome: JobOutcome | null = null;
    try {
      if (!control.signal.aborted) {
        let source: SourceInfo | null = null;
        try {
          source = await probeSource({
            ffprobePath: deps.config.ffprobePath,
            inputUrl,
            timeoutMs: deps.config.probeTimeoutMs,
            attempts: deps.config.probeAttempts,
            signal: control.signal,
            secrets: [inputUrl],
            onAttemptError: (error, attemptNumber) => {
              deps.log.warn("ffprobe attempt failed", {
                ...baseMeta,
                probeAttempt: attemptNumber,
                errorName: error.name,
                code:
                  error instanceof PreflightError ||
                  error instanceof ProbeProcessError
                    ? error.code
                    : undefined,
              });
            },
          });
        } catch (error) {
          if (error instanceof AbortError || control.signal.aborted) {
            // Mapped to the shared abort outcome below.
          } else if (error instanceof PreflightError) {
            deps.log.warn("source rejected by preflight", {
              ...baseMeta,
              code: error.code,
              message: error.message,
            });
            await reportDegraded("preflight_rejected");
            outcome = { action: "ack" };
          } else if (error instanceof ProbeProcessError) {
            const terminal =
              error.code === "probe_spawn_failed" ||
              error.code === "probe_invalid_output";
            deps.log.warn("ffprobe failed", {
              ...baseMeta,
              code: error.code,
              diagnostic: error.diagnostic ?? null,
            });
            if (terminal) {
              await reportDegraded("probe_failed");
              outcome = { action: "ack" };
            } else {
              outcome = { action: "pending", reason: "probe_failed" };
            }
          } else {
            deps.log.warn("ffprobe error", {
              ...baseMeta,
              errorName: errorName(error),
            });
            outcome = { action: "pending", reason: "probe_error" };
          }
        }

        if (source && !control.signal.aborted) {
          const renditions = buildLadder(
            {
              width: source.video.width,
              height: source.video.height,
              fps: source.video.fps,
            },
            { segmentDurationSeconds: deps.config.hlsSegmentDurationSeconds },
          );
          deps.log.info("source probed", {
            ...baseMeta,
            videoCodec: source.video.codec,
            width: source.video.width,
            height: source.video.height,
            fps: source.video.fps,
            audioCodec: source.audio?.codec ?? null,
            audioChannels: source.audio?.channels ?? 0,
            renditions: renditions.map(
              (rendition) =>
                `${rendition.name}:${rendition.width}x${rendition.height}@${rendition.fps}`,
            ),
          });

          const result = await supervise({
            config: deps.config,
            redis: deps.redis,
            leaseKeeper: keeper,
            control,
            logger: deps.log,
            inputUrl,
            source,
            renditions,
            sweeper: deps.sweeper,
          });

          if (result.kind === "failed") {
            deps.log.error("encoder failed permanently", {
              ...baseMeta,
              failures: result.failures,
              maxRestarts: result.maxRestarts,
              lastPublishedRun: result.lastPublishedRun,
            });
            await reportDegraded("transcoder_failed");
            if (result.lastPublishedRun !== null) {
              try {
                const removed = await deleteOutputBindingIfOwned(
                  deps.redis,
                  payload.sessionId,
                  buildOutputPath(payload.sessionId, result.lastPublishedRun),
                );
                if (removed) {
                  deps.log.warn("removed worker output binding after encoder failure", {
                    ...baseMeta,
                    run: result.lastPublishedRun,
                  });
                }
              } catch (error) {
                deps.log.warn("failed to remove output binding after encoder failure", {
                  ...baseMeta,
                  run: result.lastPublishedRun,
                  errorName: errorName(error),
                });
              }
            }
            outcome = { action: "ack" };
          } else {
            deps.log.info("encoder session stopped", {
              ...baseMeta,
              reason: result.reason,
              runs: result.runs,
              lastPublishedRun: result.lastPublishedRun,
            });
            outcome =
              result.reason === "shutdown"
                ? { action: "pending", reason: "shutdown" }
                : { action: "ack" };
          }
        }
      }

      if (!outcome) {
        outcome = abortOutcome(control);
      }
    } catch (error) {
      if (error instanceof AbortError || control.signal.aborted) {
        outcome = abortOutcome(control);
      } else {
        deps.log.error("job execution failed unexpectedly", {
          ...baseMeta,
          errorName: errorName(error),
        });
        outcome = { action: "pending", reason: "job_exception" };
      }
    } finally {
      await keeper.stop();
      const released = await keeper.release();
      if (released === "failed") {
        deps.log.warn("worker lease release failed; lease will expire by ttl", {
          ...baseMeta,
          fence: lease.fence,
          terminalState: keeper.terminalState,
        });
      } else if (released === "lease_lost") {
        deps.log.warn("worker lease was no longer held at release", {
          ...baseMeta,
          fence: lease.fence,
        });
      }
      if (released === "released") {
        deps.log.info("worker lease released", {
          ...baseMeta,
          fence: lease.fence,
        });
      }
    }

    return outcome;
  };
}
