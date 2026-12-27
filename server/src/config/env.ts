import { z } from "zod";

export type StreamTarget = "development" | "production" | "test";

export type Config = {
  env: StreamTarget;
  port: number;
  host: string;
  databaseUrl: string;
  redisUrl: string;
  publicIngest: {
    rtmp: string;
    srt: string;
  };
  publicHlsBaseUrl: string;
  playbackTokenSecret: string;
  playbackTokenTtlMs: number;
  corsOrigins: string[];
  mediaHookSecret: string;
  mediaEventSecret: string;
  mediaEventReplayWindowMs: number;
  mediaApiUrl: string;
  mediaNodeId: string;
  reconcilerIntervalMs: number;
  reconnectGraceMs: number;
  ingestIdleTimeoutMs: number;
  runReconciler: boolean;
  outboxIntervalMs: number;
  runOutboxDispatcher: boolean;
  workerHookSecret: string;
  workerLeaseTtlMs: number;
  workerLeaseGraceMs: number;
  runRetentionCleanup: boolean;
  retentionCleanupIntervalMs: number;
  webhookEventRetentionMs: number;
  outboxRetentionMs: number;
};

const emptyToUndefined = (value: unknown) => (value === "" ? undefined : value);
const stripTrailingSlashes = (value: string) => value.replace(/\/+$/, "");

function parseUrlWithProtocols(value: string, protocols: string[]): boolean {
  try {
    return protocols.includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function isBareHttpOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === "" &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}

const postgresUrlSchema = z.string().refine(
  (value) => parseUrlWithProtocols(value, ["postgres:", "postgresql:"]),
  "must be a postgres:// or postgresql:// URL",
);

const redisUrlSchema = z.string().refine(
  (value) => parseUrlWithProtocols(value, ["redis:", "rediss:"]),
  "must be a redis:// or rediss:// URL",
);

const httpUrlSchema = z
  .string()
  .refine((value) => parseUrlWithProtocols(value, ["http:", "https:"]), "must be an http(s) URL")
  .transform(stripTrailingSlashes);

const httpOriginSchema = z
  .string()
  .refine(isBareHttpOrigin, "must be a bare http(s) origin")
  .transform((value) => new URL(value).origin);

const ingestUrlSchema = (protocols: string[]) =>
  z.string().refine(
    (value) => parseUrlWithProtocols(value, protocols),
    `must be a ${protocols.map((p) => `${p}//`).join(" or ")} URL`,
  ).transform(stripTrailingSlashes);

const csvOriginsSchema = z.preprocess(
  (value) => {
    if (value === undefined || value === "") return undefined;
    if (typeof value !== "string") return value;
    return value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
      .map(stripTrailingSlashes);
  },
  z.array(httpOriginSchema).min(1).default(["http://localhost:3000"]),
);

const envSchema = z.object({
  NODE_ENV: z.preprocess(
    emptyToUndefined,
    z.enum(["development", "production", "test"]).default("development"),
  ),
  PORT: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1).max(65535).default(8000),
  ),
  HOST: z.preprocess(emptyToUndefined, z.string().min(1).default("0.0.0.0")),
  DATABASE_URL: postgresUrlSchema,
  REDIS_URL: redisUrlSchema,
  PUBLIC_INGEST_RTMP_URL: z.preprocess(
    emptyToUndefined,
    ingestUrlSchema(["rtmp:"]).default("rtmp://localhost:1935"),
  ),
  PUBLIC_INGEST_SRT_URL: z.preprocess(
    emptyToUndefined,
    ingestUrlSchema(["srt:"]).default("srt://localhost:8890"),
  ),
  PUBLIC_HLS_BASE_URL: z.preprocess(
    emptyToUndefined,
    httpUrlSchema.default("http://localhost:8080/hls"),
  ),
  PLAYBACK_TOKEN_SECRET: z.string().min(32, "must be at least 32 characters"),
  PLAYBACK_TOKEN_TTL_MS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(10_000).max(3_600_000).default(120_000),
  ),
  CORS_ORIGINS: csvOriginsSchema,
  MEDIA_HOOK_SECRET: z.string().min(32, "must be at least 32 characters"),
  MEDIA_EVENT_SECRET: z.string().min(32, "must be at least 32 characters"),
  MEDIA_EVENT_REPLAY_WINDOW_MS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1000).max(300_000).default(60_000),
  ),
  MEDIA_API_URL: z.preprocess(
    emptyToUndefined,
    httpUrlSchema.default("http://localhost:9997"),
  ),
  MEDIA_NODE_ID: z.preprocess(emptyToUndefined, z.string().min(1).default("media-1")),
  RECONCILER_INTERVAL_MS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(500).max(60_000).default(2000),
  ),
  RECONNECT_GRACE_MS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(0).max(120_000).default(15_000),
  ),
  INGEST_IDLE_TIMEOUT_MS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1000).max(3_600_000).default(30_000),
  ),
  RUN_RECONCILER: z.preprocess(
    emptyToUndefined,
    z.enum(["true", "false"]).default("true"),
  ),
  OUTBOX_POLL_INTERVAL_MS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(100).max(60_000).default(1000),
  ),
  RUN_OUTBOX_DISPATCHER: z.preprocess(
    emptyToUndefined,
    z.enum(["true", "false"]).default("true"),
  ),
  WORKER_HOOK_SECRET: z.string().min(32, "must be at least 32 characters"),
  WORKER_LEASE_TTL_MS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(3000).max(120_000).default(15_000),
  ),
  WORKER_LEASE_GRACE_MS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(0).max(300_000).default(30_000),
  ),
  RUN_RETENTION_CLEANUP: z.preprocess(
    emptyToUndefined,
    z.enum(["true", "false"]).default("true"),
  ),
  RETENTION_CLEANUP_INTERVAL_MS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1000).max(86_400_000).default(3_600_000),
  ),
  WEBHOOK_EVENT_RETENTION_MS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(60_000).max(31_536_000_000).default(2_592_000_000),
  ),
  OUTBOX_RETENTION_MS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(60_000).max(31_536_000_000).default(604_800_000),
  ),
});

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const value = parsed.data;
  return {
    env: value.NODE_ENV,
    port: value.PORT,
    host: value.HOST,
    databaseUrl: value.DATABASE_URL,
    redisUrl: value.REDIS_URL,
    publicIngest: {
      rtmp: value.PUBLIC_INGEST_RTMP_URL,
      srt: value.PUBLIC_INGEST_SRT_URL,
    },
    publicHlsBaseUrl: value.PUBLIC_HLS_BASE_URL,
    playbackTokenSecret: value.PLAYBACK_TOKEN_SECRET,
    playbackTokenTtlMs: value.PLAYBACK_TOKEN_TTL_MS,
    corsOrigins: value.CORS_ORIGINS,
    mediaHookSecret: value.MEDIA_HOOK_SECRET,
    mediaEventSecret: value.MEDIA_EVENT_SECRET,
    mediaEventReplayWindowMs: value.MEDIA_EVENT_REPLAY_WINDOW_MS,
    mediaApiUrl: value.MEDIA_API_URL,
    mediaNodeId: value.MEDIA_NODE_ID,
    reconcilerIntervalMs: value.RECONCILER_INTERVAL_MS,
    reconnectGraceMs: value.RECONNECT_GRACE_MS,
    ingestIdleTimeoutMs: value.INGEST_IDLE_TIMEOUT_MS,
    runReconciler: value.RUN_RECONCILER === "true",
    outboxIntervalMs: value.OUTBOX_POLL_INTERVAL_MS,
    runOutboxDispatcher: value.RUN_OUTBOX_DISPATCHER === "true",
    workerHookSecret: value.WORKER_HOOK_SECRET,
    workerLeaseTtlMs: value.WORKER_LEASE_TTL_MS,
    workerLeaseGraceMs: value.WORKER_LEASE_GRACE_MS,
    runRetentionCleanup: value.RUN_RETENTION_CLEANUP === "true",
    retentionCleanupIntervalMs: value.RETENTION_CLEANUP_INTERVAL_MS,
    webhookEventRetentionMs: value.WEBHOOK_EVENT_RETENTION_MS,
    outboxRetentionMs: value.OUTBOX_RETENTION_MS,
  };
}
