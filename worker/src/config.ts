import { hostname } from "node:os";
import { z } from "zod";

export type WorkerConfig = {
  redisUrl: string;
  workerApiUrl: string;
  workerHookSecret: string;
  workerId: string;
  hlsRoot: string;
  mediaRtspBaseUrl: string;
  ffmpegPath: string;
  ffprobePath: string;
  workerLeaseTtlMs: number;
  hlsSegmentDurationSeconds: number;
  hlsPlaylistSize: number;
  hlsRetentionSegments: number;
  sweeperIntervalMs: number;
  attemptRetentionMs: number;
  sessionRetentionMs: number;
  tempFileMaxAgeMs: number;
  minFreeDiskBytes: number;
  encoderMaxRestarts: number;
  encoderRestartBackoffMs: number;
  encoderRestartMaxBackoffMs: number;
  probeTimeoutMs: number;
  probeAttempts: number;
  playlistPollIntervalMs: number;
  progressLogIntervalMs: number;
  healthyRunMs: number;
  consumerBlockMs: number;
  reclaimMinIdleMs: number;
  outputTtlSeconds: number;
};

const emptyToUndefined = (value: unknown) => (value === "" ? undefined : value);
const stripTrailingSlashes = (value: string) => value.replace(/\/+$/, "");

// The API validates worker IDs as 1..128 chars matching [A-Za-z0-9._:-]+.
// Hostnames can contain other characters or make the default id too long, so
// sanitize and clamp while preserving the pid suffix for uniqueness.
export function defaultWorkerId(host: string, pid: number): string {
  const suffix = `-${pid}`;
  const rawHost = host.replace(/[^A-Za-z0-9._:-]/g, "-") || "host";
  const maxHostLength = Math.max(1, 128 - "worker-".length - suffix.length);
  const sanitizedHost = rawHost.slice(0, maxHostLength);
  return `worker-${sanitizedHost}${suffix}`;
}

function hasProtocol(value: string, protocols: string[]): boolean {
  try {
    return protocols.includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

const redisUrlSchema = z
  .string()
  .refine((value) => hasProtocol(value, ["redis:", "rediss:"]), "must be a redis:// or rediss:// URL");

const httpUrlSchema = z
  .string()
  .refine((value) => hasProtocol(value, ["http:", "https:"]), "must be an http(s) URL")
  .transform(stripTrailingSlashes);

const rtspUrlSchema = z
  .string()
  .refine((value) => hasProtocol(value, ["rtsp:", "rtsps:"]), "must be an rtsp:// or rtsps:// URL")
  .transform(stripTrailingSlashes);

function intRange(min: number, max: number, fallback: number) {
  return z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(min).max(max).default(fallback),
  );
}

function stringDefault(fallback: string, schema: z.ZodString = z.string().min(1)) {
  return z.preprocess(emptyToUndefined, schema.default(fallback));
}

const envSchema = z.object({
  REDIS_URL: redisUrlSchema,
  WORKER_API_URL: z.preprocess(
    emptyToUndefined,
    httpUrlSchema.default("http://localhost:8000"),
  ),
  WORKER_HOOK_SECRET: z.string().min(32, "must be at least 32 characters"),
  WORKER_ID: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9._:-]+$/, "Invalid worker id")
      .optional(),
  ),
  HLS_ROOT: stringDefault("/hls", z.string().min(1).max(512)),
  MEDIA_RTSP_BASE_URL: z.preprocess(
    emptyToUndefined,
    rtspUrlSchema.default("rtsp://localhost:8554"),
  ),
  FFMPEG_PATH: stringDefault("ffmpeg", z.string().min(1).max(512)),
  FFPROBE_PATH: stringDefault("ffprobe", z.string().min(1).max(512)),
  WORKER_LEASE_TTL_MS: intRange(3000, 120_000, 15_000),
  HLS_SEGMENT_DURATION_SECONDS: intRange(1, 10, 2),
  HLS_PLAYLIST_SIZE: intRange(3, 300, 30),
  HLS_RETENTION_SEGMENTS: intRange(0, 100, 10),
  SWEEPER_INTERVAL_MS: intRange(1000, 3_600_000, 15_000),
  ATTEMPT_RETENTION_MS: intRange(0, 7 * 24 * 60 * 60 * 1000, 5 * 60 * 1000),
  SESSION_RETENTION_MS: intRange(0, 7 * 24 * 60 * 60 * 1000, 30 * 60 * 1000),
  TEMP_FILE_MAX_AGE_MS: intRange(1000, 24 * 60 * 60 * 1000, 10 * 60 * 1000),
  MIN_FREE_DISK_BYTES: intRange(0, Number.MAX_SAFE_INTEGER, 1024 * 1024 * 1024),
  ENCODER_MAX_RESTARTS: intRange(0, 20, 5),
  ENCODER_RESTART_BACKOFF_MS: intRange(100, 10 * 60 * 1000, 1000),
  ENCODER_RESTART_MAX_BACKOFF_MS: intRange(100, 60 * 60 * 1000, 15_000),
  PROBE_TIMEOUT_MS: intRange(1000, 120_000, 10_000),
  PROBE_ATTEMPTS: intRange(1, 20, 5),
  PLAYLIST_POLL_INTERVAL_MS: intRange(100, 60_000, 1000),
  PROGRESS_LOG_INTERVAL_MS: intRange(1000, 3_600_000, 10_000),
  HEALTHY_RUN_MS: intRange(1000, 24 * 60 * 60 * 1000, 60_000),
  CONSUMER_BLOCK_MS: intRange(100, 60_000, 5000),
  RECLAIM_MIN_IDLE_MS: intRange(0, 3_600_000, 60_000),
  OUTPUT_TTL_SECONDS: intRange(60, 30 * 24 * 60 * 60, 7 * 24 * 60 * 60),
});

export function loadWorkerConfig(
  env: Record<string, string | undefined> = process.env,
): WorkerConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid worker configuration: ${details}`);
  }

  const value = parsed.data;
  return {
    redisUrl: value.REDIS_URL,
    workerApiUrl: value.WORKER_API_URL,
    workerHookSecret: value.WORKER_HOOK_SECRET,
    workerId: value.WORKER_ID ?? defaultWorkerId(hostname(), process.pid),
    hlsRoot: value.HLS_ROOT,
    mediaRtspBaseUrl: value.MEDIA_RTSP_BASE_URL,
    ffmpegPath: value.FFMPEG_PATH,
    ffprobePath: value.FFPROBE_PATH,
    workerLeaseTtlMs: value.WORKER_LEASE_TTL_MS,
    hlsSegmentDurationSeconds: value.HLS_SEGMENT_DURATION_SECONDS,
    hlsPlaylistSize: value.HLS_PLAYLIST_SIZE,
    hlsRetentionSegments: value.HLS_RETENTION_SEGMENTS,
    sweeperIntervalMs: value.SWEEPER_INTERVAL_MS,
    attemptRetentionMs: value.ATTEMPT_RETENTION_MS,
    sessionRetentionMs: value.SESSION_RETENTION_MS,
    tempFileMaxAgeMs: value.TEMP_FILE_MAX_AGE_MS,
    minFreeDiskBytes: value.MIN_FREE_DISK_BYTES,
    encoderMaxRestarts: value.ENCODER_MAX_RESTARTS,
    encoderRestartBackoffMs: value.ENCODER_RESTART_BACKOFF_MS,
    encoderRestartMaxBackoffMs: value.ENCODER_RESTART_MAX_BACKOFF_MS,
    probeTimeoutMs: value.PROBE_TIMEOUT_MS,
    probeAttempts: value.PROBE_ATTEMPTS,
    playlistPollIntervalMs: value.PLAYLIST_POLL_INTERVAL_MS,
    progressLogIntervalMs: value.PROGRESS_LOG_INTERVAL_MS,
    healthyRunMs: value.HEALTHY_RUN_MS,
    consumerBlockMs: value.CONSUMER_BLOCK_MS,
    reclaimMinIdleMs: value.RECLAIM_MIN_IDLE_MS,
    outputTtlSeconds: value.OUTPUT_TTL_SECONDS,
  };
}
