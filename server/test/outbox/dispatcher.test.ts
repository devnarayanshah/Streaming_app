import { describe, expect, test } from "bun:test";
import {
  OUTBOX_MAX_ATTEMPTS,
  computeOutboxRetryDelayMs,
  dispatchOutboxBatch,
  type JobPublisher,
  type OutboxRow,
  type OutboxStore,
  type OutboxTransaction,
  type StreamJob,
} from "../../src/outbox/dispatcher";
import type { TranscodeStartPayload } from "../../src/outbox/schemas";

function validPayload(overrides: Partial<TranscodeStartPayload> = {}): TranscodeStartPayload {
  return {
    version: 1,
    sessionId: "11111111-1111-4111-8111-111111111111",
    streamId: "22222222-2222-4222-8222-222222222222",
    channelId: "33333333-3333-4333-8333-333333333333",
    attempt: 1,
    ingestNode: "media-1",
    ...overrides,
  };
}

function row(overrides: Partial<OutboxRow> = {}): OutboxRow {
  return {
    id: 1,
    topic: "transcode.start",
    payload: validPayload(),
    attempts: 0,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

class MemoryOutboxStore implements OutboxStore {
  rows: Array<
    OutboxRow & {
      publishedAt?: Date;
      failedAt?: Date;
      nextAttemptAt: Date;
      lastError?: string | null;
    }
  >;
  transactions = 0;

  constructor(rows: Array<OutboxRow & { nextAttemptAt?: Date }>) {
    this.rows = rows.map((item) => ({
      ...item,
      nextAttemptAt: item.nextAttemptAt ?? new Date(0),
    }));
  }

  async withTransaction<T>(fn: (tx: OutboxTransaction) => Promise<T>): Promise<T> {
    this.transactions += 1;
    const tx: OutboxTransaction = {
      lockPending: async (limit, now) =>
        this.rows
          .filter(
            (item) =>
              !item.publishedAt &&
              !item.failedAt &&
              item.nextAttemptAt.getTime() <= now.getTime(),
          )
          .sort(
            (a, b) =>
              a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime() ||
              a.createdAt.getTime() - b.createdAt.getTime() ||
              a.id - b.id,
          )
          .slice(0, limit)
          .map((item) => ({ ...item })),
      markPublished: async (id, now) => {
        const target = this.rows.find((item) => item.id === id);
        if (!target) return;
        target.publishedAt = now;
        target.attempts += 1;
        target.lastError = null;
      },
      markFailed: async (id, failure) => {
        const target = this.rows.find((item) => item.id === id);
        if (!target) return;
        target.attempts += 1;
        target.lastError = failure.error;
        target.nextAttemptAt = failure.retryAt ?? failure.now;
        if (failure.deadLetter) target.failedAt = failure.now;
      },
    };
    return fn(tx);
  }
}

describe("dispatchOutboxBatch", () => {
  test("publishes pending rows and marks them published", async () => {
    const store = new MemoryOutboxStore([row()]);
    const published: StreamJob[] = [];
    const publisher: JobPublisher = {
      async publish(job) {
        published.push(job);
      },
    };
    const now = new Date("2026-01-01T00:00:05.000Z");

    const summary = await dispatchOutboxBatch({ store, publisher, now: () => now });

    expect(summary).toEqual({ published: 1, failed: 0, deadLettered: 0 });
    expect(store.transactions).toBe(1);
    expect(published).toEqual([
      {
        jobId: "1",
        topic: "transcode.start",
        payload: validPayload(),
        enqueuedAt: "2026-01-01T00:00:00.000Z",
      },
    ]);
    expect(store.rows[0]?.publishedAt).toEqual(now);
    expect(store.rows[0]?.attempts).toBe(1);
    expect(JSON.stringify(published)).not.toContain("sk_live_");
  });

  test("marks rows with invalid payloads failed without publishing", async () => {
    const store = new MemoryOutboxStore([
      row({ id: 7, payload: { ...validPayload(), streamKey: "sk_live_secret" } as never }),
    ]);
    let called = false;
    const publisher: JobPublisher = {
      async publish() {
        called = true;
      },
    };
    const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];

    const summary = await dispatchOutboxBatch({
      store,
      publisher,
      log: (message, meta) => logs.push({ message, meta }),
    });

    expect(summary).toEqual({ published: 0, failed: 1, deadLettered: 1 });
    expect(called).toBe(false);
    expect(store.rows[0]?.lastError).toBe("invalid_payload");
    expect(store.rows[0]?.attempts).toBe(1);
    expect(store.rows[0]?.failedAt).toBeInstanceOf(Date);
    expect(logs[0]).toEqual({
      message: "outbox publish failed",
      meta: {
        id: 7,
        topic: "transcode.start",
        error: "invalid_payload",
        attempts: 1,
        deadLetter: true,
      },
    });

    const second = await dispatchOutboxBatch({ store, publisher });
    expect(second).toEqual({ published: 0, failed: 0, deadLettered: 0 });
    expect(called).toBe(false);
  });

  test("marks publisher failures failed using only safe error codes", async () => {
    const store = new MemoryOutboxStore([
      row({ id: 1 }),
      row({ id: 2, createdAt: new Date("2026-01-01T00:00:01.000Z") }),
    ]);
    const publisher: JobPublisher = {
      async publish(job) {
        if (job.jobId === "1") {
          const error = new Error("secret stream key in message") as Error & { code?: string };
          error.code = "ECONNREFUSED";
          throw error;
        }
        throw new Error("raw publisher failure with sensitive details");
      },
    };
    const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];

    const summary = await dispatchOutboxBatch({
      store,
      publisher,
      log: (message, meta) => logs.push({ message, meta }),
    });

    expect(summary).toEqual({ published: 0, failed: 2, deadLettered: 0 });
    expect(store.rows[0]?.lastError).toBe("ECONNREFUSED");
    expect(store.rows[1]?.lastError).toBe("publish_failed");
    expect(store.rows[0]?.failedAt).toBeUndefined();
    expect(JSON.stringify(logs)).not.toContain("sensitive");
    expect(JSON.stringify(logs)).not.toContain("stream key");
  });

  test("publishes at most the batch limit and leaves later rows pending", async () => {
    const store = new MemoryOutboxStore([row({ id: 1 }), row({ id: 2 }), row({ id: 3 })]);
    const publishedIds: string[] = [];
    const publisher: JobPublisher = {
      async publish(job) {
        publishedIds.push(job.jobId);
      },
    };

    const summary = await dispatchOutboxBatch({ store, publisher, limit: 2 });

    expect(summary).toEqual({ published: 2, failed: 0, deadLettered: 0 });
    expect(publishedIds).toEqual(["1", "2"]);
    expect(store.rows[2]?.publishedAt).toBeUndefined();

    const second = await dispatchOutboxBatch({ store, publisher, limit: 2 });
    expect(second).toEqual({ published: 1, failed: 0, deadLettered: 0 });
    expect(publishedIds).toEqual(["1", "2", "3"]);
  });

  test("retries transient failures with exponential backoff without blocking due rows", async () => {
    const t0 = new Date("2026-01-01T00:00:00.000Z");
    const failing = row({ id: 1 });
    const due = row({ id: 2, createdAt: new Date("2026-01-01T00:00:01.000Z") });
    const store = new MemoryOutboxStore([failing, due]);
    let failFirst = true;
    const published: string[] = [];
    const publisher: JobPublisher = {
      async publish(job) {
        if (job.jobId === "1" && failFirst) {
          failFirst = false;
          throw new Error("redis unavailable");
        }
        published.push(job.jobId);
      },
    };

    const first = await dispatchOutboxBatch({ store, publisher, now: () => t0 });
    expect(first).toEqual({ published: 1, failed: 1, deadLettered: 0 });
    expect(published).toEqual(["2"]);
    expect(store.rows[0]?.attempts).toBe(1);
    expect(store.rows[0]?.nextAttemptAt).toEqual(
      new Date(t0.getTime() + computeOutboxRetryDelayMs(1)),
    );
    expect(store.rows[0]?.failedAt).toBeUndefined();
    expect(store.rows[0]?.publishedAt).toBeUndefined();

    const beforeRetry = new Date(t0.getTime() + computeOutboxRetryDelayMs(1) - 1);
    const second = await dispatchOutboxBatch({
      store,
      publisher,
      now: () => beforeRetry,
    });
    expect(second).toEqual({ published: 0, failed: 0, deadLettered: 0 });

    const atRetry = new Date(t0.getTime() + computeOutboxRetryDelayMs(1));
    const third = await dispatchOutboxBatch({ store, publisher, now: () => atRetry });
    expect(third).toEqual({ published: 1, failed: 0, deadLettered: 0 });
    expect(published).toEqual(["2", "1"]);
    expect(store.rows[0]?.publishedAt).toEqual(atRetry);
  });

  test("dead-letters rows after the maximum attempts and skips them later", async () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    const store = new MemoryOutboxStore([
      row({ id: 9, attempts: OUTBOX_MAX_ATTEMPTS - 1 }),
    ]);
    const publisher: JobPublisher = {
      async publish() {
        throw new Error("redis still down");
      },
    };

    const summary = await dispatchOutboxBatch({ store, publisher, now: () => now });
    expect(summary).toEqual({ published: 0, failed: 1, deadLettered: 1 });
    expect(store.rows[0]?.attempts).toBe(OUTBOX_MAX_ATTEMPTS);
    expect(store.rows[0]?.failedAt).toEqual(now);
    expect(store.rows[0]?.nextAttemptAt).toEqual(now);

    const later = await dispatchOutboxBatch({
      store,
      publisher,
      now: () => new Date(now.getTime() + 60 * 60 * 1000),
    });
    expect(later).toEqual({ published: 0, failed: 0, deadLettered: 0 });
  });
});
