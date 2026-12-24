import Redis from "ioredis";
import { z } from "zod";
import { sessionMediaKey } from "../media/store";
import { JOB_STREAM_KEY } from "../outbox/redis-publisher";
import {
  outboxPayloadSchemas,
  outboxTopicSchema,
  type OutboxTopic,
  type TranscodeStartPayload,
} from "../outbox/schemas";

const WORKER_GROUP = "workers";

const redisUrlSchema = z.string().refine(
  (value) => {
    try {
      return ["redis:", "rediss:"].includes(new URL(value).protocol);
    } catch {
      return false;
    }
  },
  "must be a redis:// or rediss:// URL",
);

const workerEnvSchema = z.object({
  REDIS_URL: redisUrlSchema,
  WORKER_HOOK_SECRET: z.string().min(32, "must be at least 32 characters"),
  WORKER_API_URL: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z
      .string()
      .refine((value) => {
        try {
          return ["http:", "https:"].includes(new URL(value).protocol);
        } catch {
          return false;
        }
      }, "must be an http(s) URL")
      .transform((value) => value.replace(/\/+$/, ""))
      .default("http://localhost:8000"),
  ),
  WORKER_ID: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9._:-]+$/, "Invalid worker id")
      .default("fake-worker"),
  ),
  WORKER_LEASE_TTL_MS: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(3000).max(120_000).default(15_000),
  ),
  FAKE_WORK_MS: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(0).max(120_000).default(3000),
  ),
  FAKE_BLOCK_MS: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(100).max(30_000).default(2000),
  ),
});

type FakeWorkerConfig = {
  redisUrl: string;
  workerHookSecret: string;
  workerApiUrl: string;
  workerId: string;
  leaseTtlMs: number;
  workMs: number;
  blockMs: number;
};

function loadFakeWorkerConfig(
  env: Record<string, string | undefined> = process.env,
): FakeWorkerConfig {
  const parsed = workerEnvSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid fake worker configuration: ${details}`);
  }
  const value = parsed.data;
  return {
    redisUrl: value.REDIS_URL,
    workerHookSecret: value.WORKER_HOOK_SECRET,
    workerApiUrl: value.WORKER_API_URL,
    workerId: value.WORKER_ID,
    leaseTtlMs: value.WORKER_LEASE_TTL_MS,
    workMs: value.FAKE_WORK_MS,
    blockMs: value.FAKE_BLOCK_MS,
  };
}

type StreamEntry = {
  id: string;
  fields: string[];
};

function extractEntries(raw: unknown): StreamEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: StreamEntry[] = [];
  for (const stream of raw) {
    if (!Array.isArray(stream) || stream.length < 2) continue;
    const messages = stream[1];
    if (!Array.isArray(messages)) continue;
    for (const message of messages) {
      if (!Array.isArray(message) || message.length < 2) continue;
      const fields = message[1];
      if (!Array.isArray(fields)) continue;
      entries.push({
        id: String(message[0]),
        fields: fields.map(String),
      });
    }
  }
  return entries;
}

function fieldsToRecord(fields: string[]): Record<string, string> {
  const record: Record<string, string> = {};
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const key = fields[i];
    const value = fields[i + 1];
    if (key !== undefined && value !== undefined) {
      record[key] = value;
    }
  }
  return record;
}

type ParsedJob = {
  streamId: string;
  jobId: string;
  topic: OutboxTopic;
  payload: TranscodeStartPayload;
};

function parseJob(entry: StreamEntry): ParsedJob | null {
  const record = fieldsToRecord(entry.fields);
  const jobId = record.jobId;
  if (!jobId || jobId.length > 128) return null;
  const topic = outboxTopicSchema.safeParse(record.topic);
  if (!topic.success) return null;
  const rawPayload = record.payload;
  if (!rawPayload) return null;

  let payloadJson: unknown;
  try {
    payloadJson = JSON.parse(rawPayload);
  } catch {
    return null;
  }
  const parsedPayload = outboxPayloadSchemas[topic.data].safeParse(payloadJson);
  if (!parsedPayload.success) return null;

  return {
    streamId: entry.id,
    jobId,
    topic: topic.data,
    payload: parsedPayload.data,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type Lease = {
  sessionId: string;
  attempt: number;
  workerId: string;
  fence: number;
  ttlMs: number;
};

type ApiResult<T> =
  | { kind: "ok"; data: T }
  | { kind: "rejected"; status: number; code: string | null }
  | { kind: "retry"; reason: string };

async function postWorkerApi<T>(
  config: FakeWorkerConfig,
  path: string,
  body: Record<string, unknown>,
): Promise<ApiResult<T>> {
  let response: Response;
  try {
    response = await fetch(`${config.workerApiUrl}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-worker-secret": config.workerHookSecret,
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    return { kind: "retry", reason: error instanceof Error ? error.name : "network_error" };
  }

  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (response.ok) {
    return { kind: "ok", data: data as T };
  }

  if (response.status >= 500) {
    return { kind: "retry", reason: `http_${response.status}` };
  }

  const record = data as { error?: { code?: unknown } } | null;
  const code = typeof record?.error?.code === "string" ? record.error.code : null;
  return { kind: "rejected", status: response.status, code };
}

function log(message: string, meta: Record<string, unknown> = {}): void {
  console.log(`[fake-worker] ${message}`, JSON.stringify(meta));
}

async function waitForRedis(redis: Redis): Promise<void> {
  if (redis.status === "ready") return;
  await new Promise<void>((resolve, reject) => {
    const onReady = () => {
      redis.off("error", onError);
      resolve();
    };
    const onError = (error: Error) => {
      redis.off("ready", onReady);
      reject(error);
    };
    redis.once("ready", onReady);
    redis.once("error", onError);
  });
}

async function main(): Promise<void> {
  const config = loadFakeWorkerConfig();
  const redis = new Redis(config.redisUrl, {
    maxRetriesPerRequest: null,
    enableOfflineQueue: true,
  });
  redis.on("error", (error) => {
    log("redis error", { name: error.name });
  });
  await waitForRedis(redis);

  try {
    await redis.xgroup("CREATE", JOB_STREAM_KEY, WORKER_GROUP, "0", "MKSTREAM");
    log("created consumer group", { stream: JOB_STREAM_KEY, group: WORKER_GROUP });
  } catch (error) {
    if (!(error instanceof Error && error.message.includes("BUSYGROUP"))) {
      throw error;
    }
  }

  let stopping = false;
  const requestStop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log("shutdown requested", { signal, workerId: config.workerId });
  };
  process.on("SIGTERM", () => requestStop("SIGTERM"));
  process.on("SIGINT", () => requestStop("SIGINT"));

  log("started", {
    workerId: config.workerId,
    stream: JOB_STREAM_KEY,
    group: WORKER_GROUP,
    leaseTtlMs: config.leaseTtlMs,
  });

  async function processEntry(entry: StreamEntry): Promise<void> {
    const job = parseJob(entry);
    if (!job) {
      log("dropping malformed job", { streamId: entry.id });
      await redis.xack(JOB_STREAM_KEY, WORKER_GROUP, entry.id);
      return;
    }

    const { payload } = job;
    let lease: Lease | null = null;

    while (!stopping && !lease) {
      const acquired = await postWorkerApi<{ ok: true; lease: Lease }>(
        config,
        "/internal/workers/lease",
        {
          sessionId: payload.sessionId,
          attempt: payload.attempt,
          workerId: config.workerId,
        },
      );

      if (acquired.kind === "ok") {
        lease = acquired.data.lease;
        break;
      }
      if (acquired.kind === "retry") {
        log("lease acquire unavailable; retrying", { jobId: job.jobId, reason: acquired.reason });
        await sleep(1000);
        continue;
      }

      log("lease not acquired; skipping job", {
        jobId: job.jobId,
        sessionId: payload.sessionId,
        attempt: payload.attempt,
        status: acquired.status,
        code: acquired.code,
      });
      await redis.xack(JOB_STREAM_KEY, WORKER_GROUP, entry.id);
      return;
    }

    if (!lease) {
      return;
    }

    log("lease acquired", {
      jobId: job.jobId,
      sessionId: payload.sessionId,
      attempt: payload.attempt,
      fence: lease.fence,
    });

    // Resolve the internal ingest path through the session-scoped Redis
    // binding. Never log the path itself: it contains the stream key.
    const mediaPath = await redis.get(sessionMediaKey(payload.sessionId)).catch(() => null);
    log("resolved ingest binding", {
      jobId: job.jobId,
      sessionId: payload.sessionId,
      mediaPathResolved: Boolean(mediaPath),
    });

    let leaseLost = false;
    let heartbeats = 0;
    let heartbeatInFlight = false;
    const heartbeatIntervalMs = Math.max(
      500,
      Math.min(Math.floor(lease.ttlMs / 3), 2000),
    );
    const heartbeat = setInterval(() => {
      if (leaseLost || heartbeatInFlight || !lease) return;
      heartbeatInFlight = true;
      const currentLease = lease;
      void postWorkerApi<{ ok: true }>(config, "/internal/workers/heartbeat", {
        sessionId: currentLease.sessionId,
        attempt: currentLease.attempt,
        workerId: currentLease.workerId,
        fence: currentLease.fence,
      })
        .then((result) => {
          if (result.kind === "ok") {
            heartbeats += 1;
            return;
          }
          if (result.kind === "rejected" && result.code === "lease_lost") {
            leaseLost = true;
            log("lease lost during work", { jobId: job.jobId, fence: currentLease.fence });
            return;
          }
          log("heartbeat failed", {
            jobId: job.jobId,
            kind: result.kind,
            code: result.kind === "rejected" ? result.code : result.reason,
          });
        })
        .finally(() => {
          heartbeatInFlight = false;
        });
    }, heartbeatIntervalMs);

    try {
      await sleep(config.workMs);
    } finally {
      clearInterval(heartbeat);
      while (heartbeatInFlight) {
        await sleep(50);
      }
    }

    if (!leaseLost) {
      const released = await postWorkerApi<{ ok: true }>(config, "/internal/workers/release", {
        sessionId: lease.sessionId,
        attempt: lease.attempt,
        workerId: lease.workerId,
        fence: lease.fence,
      });
      if (released.kind === "ok") {
        log("lease released", { jobId: job.jobId, fence: lease.fence });
      } else if (released.kind === "rejected" && released.code === "lease_lost") {
        leaseLost = true;
        log("lease already lost at release", { jobId: job.jobId, fence: lease.fence });
      } else {
        log("lease release failed", {
          jobId: job.jobId,
          kind: released.kind,
          code: released.kind === "rejected" ? released.code : released.reason,
        });
      }
    }

    await redis.xack(JOB_STREAM_KEY, WORKER_GROUP, entry.id);
    log("job complete", {
      jobId: job.jobId,
      sessionId: payload.sessionId,
      attempt: payload.attempt,
      fence: lease.fence,
      heartbeats,
      leaseLost,
    });
  }

  while (!stopping) {
    const raw = await redis.xreadgroup(
      "GROUP",
      WORKER_GROUP,
      config.workerId,
      "COUNT",
      1,
      "BLOCK",
      config.blockMs,
      "STREAMS",
      JOB_STREAM_KEY,
      ">",
    );
    for (const entry of extractEntries(raw)) {
      if (stopping) break;
      await processEntry(entry);
    }
  }

  await redis.quit().catch(() => redis.disconnect());
  log("stopped", { workerId: config.workerId });
}

if (import.meta.main) {
  main().catch((error) => {
    console.error("[fake-worker] fatal", {
      name: error instanceof Error ? error.name : "unknown",
      message: error instanceof Error ? error.message : "unknown",
    });
    process.exit(1);
  });
}
