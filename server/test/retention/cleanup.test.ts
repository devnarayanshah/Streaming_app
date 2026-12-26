import { describe, expect, test } from "bun:test";
import {
  RETENTION_CLEANUP_BATCH_SIZE,
  RETENTION_CLEANUP_MAX_BATCHES,
  cleanupRetention,
  startRetentionCleanup,
  type RetentionStore,
} from "../../src/retention/cleanup";

type BatchResult = number | Error;

type StoreCalls = {
  webhook: Array<{ cutoff: Date; limit: number }>;
  outbox: Array<{ cutoff: Date; limit: number }>;
};

function scriptedStore(script: {
  webhook?: BatchResult[];
  outbox?: BatchResult[];
} = {}) {
  const calls: StoreCalls = { webhook: [], outbox: [] };
  const queues = {
    webhook: [...(script.webhook ?? [0])],
    outbox: [...(script.outbox ?? [0])],
  };
  let webhookCalls = 0;
  let outboxCalls = 0;
  const run = (queue: BatchResult[], callsForStep: Array<{ cutoff: Date; limit: number }>, cutoff: Date, limit: number) => {
    callsForStep.push({ cutoff, limit });
    const next = queue.length > 1 ? queue.shift()! : queue[0]!;
    if (next instanceof Error) throw next;
    return Promise.resolve(next);
  };

  const store: RetentionStore = {
    deleteProcessedWebhookEvents(cutoff, limit) {
      webhookCalls += 1;
      return run(queues.webhook, calls.webhook, cutoff, limit);
    },
    deleteTerminalOutboxRows(cutoff, limit) {
      outboxCalls += 1;
      return run(queues.outbox, calls.outbox, cutoff, limit);
    },
  };

  return {
    store,
    calls,
    get webhookCalls() {
      return webhookCalls;
    },
    get outboxCalls() {
      return outboxCalls;
    },
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("timed out waiting for retention scheduler");
    }
    await sleep(5);
  }
}

describe("cleanupRetention", () => {
  test("deletes processed webhook events and terminal outbox rows using separate retention cutoffs", async () => {
    const now = new Date("2026-03-01T12:00:00.000Z");
    const webhookEventRetentionMs = 30 * 24 * 60 * 60 * 1000;
    const outboxRetentionMs = 7 * 24 * 60 * 60 * 1000;
    const fake = scriptedStore({ webhook: [3], outbox: [2] });

    const summary = await cleanupRetention({
      store: fake.store,
      webhookEventRetentionMs,
      outboxRetentionMs,
      batchSize: 10,
      now: () => now,
    });

    expect(summary).toEqual({
      webhookEventsDeleted: 3,
      outboxDeleted: 2,
      failedSteps: [],
    });
    expect(fake.calls.webhook).toEqual([
      { cutoff: new Date(now.getTime() - webhookEventRetentionMs), limit: 10 },
    ]);
    expect(fake.calls.outbox).toEqual([
      { cutoff: new Date(now.getTime() - outboxRetentionMs), limit: 10 },
    ]);
  });

  test("drains full batches until a short batch, keeping each table's total separate", async () => {
    const fake = scriptedStore({ webhook: [2, 2, 1], outbox: [2, 0] });

    const summary = await cleanupRetention({
      store: fake.store,
      webhookEventRetentionMs: 1000,
      outboxRetentionMs: 2000,
      batchSize: 2,
      maxBatches: 10,
    });

    expect(summary.webhookEventsDeleted).toBe(5);
    expect(summary.outboxDeleted).toBe(2);
    expect(summary.failedSteps).toEqual([]);
    expect(fake.webhookCalls).toBe(3);
    expect(fake.outboxCalls).toBe(2);
  });

  test("caps each table at maxBatches so a backlog spans multiple ticks", async () => {
    const fake = scriptedStore({
      webhook: [2, 2, 2, 2],
      outbox: [2, 2, 2, 2],
    });

    const summary = await cleanupRetention({
      store: fake.store,
      webhookEventRetentionMs: 1000,
      outboxRetentionMs: 1000,
      batchSize: 2,
      maxBatches: 2,
    });

    expect(summary).toEqual({
      webhookEventsDeleted: 4,
      outboxDeleted: 4,
      failedSteps: [],
    });
    expect(fake.webhookCalls).toBe(2);
    expect(fake.outboxCalls).toBe(2);
  });

  test("uses bounded production batch defaults", () => {
    expect(RETENTION_CLEANUP_BATCH_SIZE).toBe(1000);
    expect(RETENTION_CLEANUP_MAX_BATCHES).toBe(50);
  });

  test("continues outbox cleanup when webhook cleanup fails and logs only bounded metadata", async () => {
    const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const fake = scriptedStore({
      webhook: [new Error("raw database failure with stream key sk_live_secret")],
      outbox: [4],
    });

    const summary = await cleanupRetention({
      store: fake.store,
      webhookEventRetentionMs: 1000,
      outboxRetentionMs: 1000,
      log: (message, meta) => logs.push({ message, meta }),
    });

    expect(summary).toEqual({
      webhookEventsDeleted: 0,
      outboxDeleted: 4,
      failedSteps: ["webhook_events"],
    });
    expect(logs).toEqual([
      {
        message: "retention cleanup step failed",
        meta: { step: "webhook_events", name: "Error" },
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain("sk_live_secret");
    expect(JSON.stringify(logs)).not.toContain("raw database failure");
  });

  test("keeps webhook deletions when outbox cleanup fails", async () => {
    const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const fake = scriptedStore({
      webhook: [1],
      outbox: [new TypeError("outbox secret details")],
    });

    const summary = await cleanupRetention({
      store: fake.store,
      webhookEventRetentionMs: 1000,
      outboxRetentionMs: 1000,
      log: (message, meta) => logs.push({ message, meta }),
    });

    expect(summary).toEqual({
      webhookEventsDeleted: 1,
      outboxDeleted: 0,
      failedSteps: ["outbox"],
    });
    expect(logs).toEqual([
      {
        message: "retention cleanup step failed",
        meta: { step: "outbox", name: "TypeError" },
      },
    ]);
  });

  test("treats non-Error throwables and malformed delete counts as failed steps", async () => {
    const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const fake = scriptedStore({
      webhook: [-1],
      outbox: [10],
    });
    fake.store.deleteTerminalOutboxRows = async () => {
      throw "raw non-error secret";
    };

    const summary = await cleanupRetention({
      store: fake.store,
      webhookEventRetentionMs: 1000,
      outboxRetentionMs: 1000,
      batchSize: 2,
      log: (message, meta) => logs.push({ message, meta }),
    });

    expect(summary).toEqual({
      webhookEventsDeleted: 0,
      outboxDeleted: 0,
      failedSteps: ["webhook_events", "outbox"],
    });
    expect(logs).toEqual([
      {
        message: "retention cleanup step failed",
        meta: { step: "webhook_events", name: "Error" },
      },
      {
        message: "retention cleanup step failed",
        meta: { step: "outbox", name: "unknown" },
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain("raw non-error secret");
  });

  test("rejects fractional and oversized batch counts before looping further", async () => {
    const fractional = scriptedStore({ webhook: [1.5], outbox: [2] });
    const first = await cleanupRetention({
      store: fractional.store,
      webhookEventRetentionMs: 1000,
      outboxRetentionMs: 1000,
      batchSize: 2,
    });
    expect(first.failedSteps).toEqual(["webhook_events"]);
    expect(fractional.webhookCalls).toBe(1);

    const oversized = scriptedStore({ webhook: [1], outbox: [3, 0] });
    const second = await cleanupRetention({
      store: oversized.store,
      webhookEventRetentionMs: 1000,
      outboxRetentionMs: 1000,
      batchSize: 2,
    });
    expect(second.failedSteps).toEqual(["outbox"]);
    expect(oversized.outboxCalls).toBe(1);
  });
});

describe("startRetentionCleanup", () => {
  test("waits one interval before the first tick, retries failed ticks, and stops cleanly", async () => {
    const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const fake = scriptedStore({
      webhook: [new Error("temporary failure"), 2, 0],
      outbox: [0, 0, 0],
    });
    const intervalMs = 50;
    const startedAt = performance.now();

    const handle = startRetentionCleanup({
      store: fake.store,
      webhookEventRetentionMs: 1000,
      outboxRetentionMs: 1000,
      intervalMs,
      log: (message, meta) => logs.push({ message, meta }),
    });

    expect(fake.webhookCalls).toBe(0);

    await waitFor(() => fake.webhookCalls >= 1);
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(intervalMs - 5);
    expect(logs).toContainEqual({
      message: "retention cleanup step failed",
      meta: { step: "webhook_events", name: "Error" },
    });

    await waitFor(() => fake.webhookCalls >= 2);
    await waitFor(() =>
      logs.some((entry) => entry.message === "retention cleanup complete"),
    );
    expect(logs.find((entry) => entry.message === "retention cleanup complete")).toMatchObject({
      meta: { webhookEventsDeleted: 2, outboxDeleted: 0, failedSteps: [] },
    });

    await handle.stop();
    const callsAtStop = fake.webhookCalls;
    await sleep(intervalMs * 2);
    expect(fake.webhookCalls).toBe(callsAtStop);
  });

  test("waits for an in-flight tick before stop resolves and does not reschedule", async () => {
    let release!: (count: number) => void;
    const inFlight = new Promise<number>((resolve) => {
      release = resolve;
    });
    let webhookCalls = 0;
    const store: RetentionStore = {
      async deleteProcessedWebhookEvents() {
        webhookCalls += 1;
        return inFlight;
      },
      async deleteTerminalOutboxRows() {
        return 0;
      },
    };

    const handle = startRetentionCleanup({
      store,
      webhookEventRetentionMs: 1000,
      outboxRetentionMs: 1000,
      intervalMs: 5,
    });

    await waitFor(() => webhookCalls === 1);
    let stopped = false;
    const stopPromise = handle.stop().then(() => {
      stopped = true;
    });
    await sleep(15);
    expect(stopped).toBe(false);
    expect(webhookCalls).toBe(1);

    release(0);
    await stopPromise;
    expect(stopped).toBe(true);
    await sleep(20);
    expect(webhookCalls).toBe(1);
  });
});
