import { describe, expect, test } from "bun:test";
import {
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
  rows: Array<OutboxRow & { publishedAt?: Date; lastError?: string | null }>;
  transactions = 0;

  constructor(rows: OutboxRow[]) {
    this.rows = rows.map((item) => ({ ...item }));
  }

  async withTransaction<T>(fn: (tx: OutboxTransaction) => Promise<T>): Promise<T> {
    this.transactions += 1;
    const tx: OutboxTransaction = {
      lockPending: async (limit) =>
        this.rows
          .filter((item) => !item.publishedAt)
          .slice(0, limit)
          .map((item) => ({ ...item })),
      markPublished: async (id, now) => {
        const target = this.rows.find((item) => item.id === id);
        if (!target) return;
        target.publishedAt = now;
        target.attempts += 1;
        target.lastError = null;
      },
      markFailed: async (id, error) => {
        const target = this.rows.find((item) => item.id === id);
        if (!target) return;
        target.attempts += 1;
        target.lastError = error;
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

    expect(summary).toEqual({ published: 1, failed: 0 });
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

    expect(summary).toEqual({ published: 0, failed: 1 });
    expect(called).toBe(false);
    expect(store.rows[0]?.lastError).toBe("invalid_payload");
    expect(store.rows[0]?.attempts).toBe(1);
    expect(logs[0]).toEqual({
      message: "outbox publish failed",
      meta: { id: 7, topic: "transcode.start", error: "invalid_payload" },
    });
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

    expect(summary).toEqual({ published: 0, failed: 2 });
    expect(store.rows[0]?.lastError).toBe("ECONNREFUSED");
    expect(store.rows[1]?.lastError).toBe("publish_failed");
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

    expect(summary).toEqual({ published: 2, failed: 0 });
    expect(publishedIds).toEqual(["1", "2"]);
    expect(store.rows[2]?.publishedAt).toBeUndefined();

    const second = await dispatchOutboxBatch({ store, publisher, limit: 2 });
    expect(second).toEqual({ published: 1, failed: 0 });
    expect(publishedIds).toEqual(["1", "2", "3"]);
  });
});
