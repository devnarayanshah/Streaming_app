import { z } from "zod";
import {
  outboxPayloadSchemas,
  outboxTopicSchema,
  type OutboxTopic,
  type TranscodeStartPayload,
} from "./schemas";

export const OUTBOX_BATCH_SIZE = 20;

export type OutboxRow = {
  id: number;
  topic: string;
  payload: Record<string, unknown>;
  attempts: number;
  createdAt: Date;
};

export type OutboxTransaction = {
  lockPending(limit: number): Promise<OutboxRow[]>;
  markPublished(id: number, now: Date): Promise<void>;
  markFailed(id: number, error: string): Promise<void>;
};

export interface OutboxStore {
  withTransaction<T>(fn: (tx: OutboxTransaction) => Promise<T>): Promise<T>;
}

export type StreamJob = {
  jobId: string;
  topic: OutboxTopic;
  payload: TranscodeStartPayload;
  enqueuedAt: string;
};

export interface JobPublisher {
  publish(job: StreamJob): Promise<void>;
}

export type DispatchSummary = {
  published: number;
  failed: number;
};

export type DispatchDeps = {
  store: OutboxStore;
  publisher: JobPublisher;
  limit?: number;
  now?: () => Date;
  log?: (message: string, meta?: Record<string, unknown>) => void;
};

const SAFE_ERROR_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

function safeErrorCode(error: unknown): string {
  if (error instanceof z.ZodError) return "invalid_payload";
  if (error && typeof error === "object") {
    const record = error as { code?: unknown; name?: unknown };
    if (typeof record.code === "string" && SAFE_ERROR_RE.test(record.code)) {
      return record.code;
    }
    if (
      typeof record.name === "string" &&
      record.name !== "Error" &&
      SAFE_ERROR_RE.test(record.name)
    ) {
      return record.name;
    }
  }
  return "publish_failed";
}

// Rows are locked with FOR UPDATE SKIP LOCKED by the store, so multiple API
// replicas can run dispatchers without publishing the same row concurrently.
// Delivery is at-least-once: a crash after XADD before commit can replay a
// job, so workers must make lease acquisition idempotent per session/attempt.
export async function dispatchOutboxBatch({
  store,
  publisher,
  limit = OUTBOX_BATCH_SIZE,
  now = () => new Date(),
  log = () => {},
}: DispatchDeps): Promise<DispatchSummary> {
  const summary: DispatchSummary = { published: 0, failed: 0 };

  await store.withTransaction(async (tx) => {
    const rows = await tx.lockPending(limit);
    for (const row of rows) {
      try {
        const topic = outboxTopicSchema.parse(row.topic);
        const payload = outboxPayloadSchemas[topic].parse(row.payload);
        await publisher.publish({
          jobId: String(row.id),
          topic,
          payload,
          enqueuedAt: row.createdAt.toISOString(),
        });
        await tx.markPublished(row.id, now());
        summary.published += 1;
      } catch (error) {
        const errorCode = safeErrorCode(error);
        await tx.markFailed(row.id, errorCode);
        summary.failed += 1;
        log("outbox publish failed", { id: row.id, topic: row.topic, error: errorCode });
      }
    }
  });

  return summary;
}

export type OutboxDispatcherHandle = {
  stop: () => Promise<void>;
};

export function startOutboxDispatcher({
  store,
  publisher,
  intervalMs,
  limit = OUTBOX_BATCH_SIZE,
  now,
  log = () => {},
}: DispatchDeps & { intervalMs: number }): OutboxDispatcherHandle {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;

  const tick = async () => {
    try {
      const summary = await dispatchOutboxBatch({ store, publisher, limit, now, log });
      if (summary.published > 0 || summary.failed > 0) {
        log("dispatched outbox rows", { ...summary });
      }
    } catch (error) {
      log("outbox dispatch failed", { name: error instanceof Error ? error.name : "unknown" });
    } finally {
      if (!stopped) {
        timer = setTimeout(() => {
          inFlight = tick();
        }, intervalMs);
      }
    }
  };

  // Start after one interval so Redis has had a moment to connect on startup.
  timer = setTimeout(() => {
    inFlight = tick();
  }, intervalMs);

  return {
    async stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      await inFlight?.catch(() => {});
    },
  };
}
