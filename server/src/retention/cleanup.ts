export const RETENTION_CLEANUP_BATCH_SIZE = 1000;
export const RETENTION_CLEANUP_MAX_BATCHES = 50;

export type RetentionStore = {
  deleteProcessedWebhookEvents(cutoff: Date, limit: number): Promise<number>;
  deleteTerminalOutboxRows(cutoff: Date, limit: number): Promise<number>;
};

export type RetentionDeps = {
  store: RetentionStore;
  webhookEventRetentionMs: number;
  outboxRetentionMs: number;
  batchSize?: number;
  maxBatches?: number;
  now?: () => Date;
  log?: (message: string, meta?: Record<string, unknown>) => void;
};

export type RetentionSummary = {
  webhookEventsDeleted: number;
  outboxDeleted: number;
  failedSteps: Array<"webhook_events" | "outbox">;
};

async function drainBatches(
  removeBatch: (cutoff: Date, limit: number) => Promise<number>,
  cutoff: Date,
  batchSize: number,
  maxBatches: number,
): Promise<number> {
  let deleted = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const count = await removeBatch(cutoff, batchSize);
    if (!Number.isSafeInteger(count) || count < 0 || count > batchSize) {
      throw new Error("unexpected retention delete count");
    }
    deleted += count;
    if (count < batchSize) break;
  }
  return deleted;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

// Each table is drained in bounded, lock-skipping batches so a large backlog
// cannot hold long locks or delete unbounded rows in one tick. A failure in one
// table is logged with bounded metadata and does not skip the other table;
// the next interval retries whatever remains.
export async function cleanupRetention({
  store,
  webhookEventRetentionMs,
  outboxRetentionMs,
  batchSize = RETENTION_CLEANUP_BATCH_SIZE,
  maxBatches = RETENTION_CLEANUP_MAX_BATCHES,
  now = () => new Date(),
  log = () => {},
}: RetentionDeps): Promise<RetentionSummary> {
  const current = now();
  const summary: RetentionSummary = {
    webhookEventsDeleted: 0,
    outboxDeleted: 0,
    failedSteps: [],
  };

  try {
    summary.webhookEventsDeleted = await drainBatches(
      (cutoff, limit) => store.deleteProcessedWebhookEvents(cutoff, limit),
      new Date(current.getTime() - webhookEventRetentionMs),
      batchSize,
      maxBatches,
    );
  } catch (error) {
    summary.failedSteps.push("webhook_events");
    log("retention cleanup step failed", {
      step: "webhook_events",
      name: errorName(error),
    });
  }

  try {
    summary.outboxDeleted = await drainBatches(
      (cutoff, limit) => store.deleteTerminalOutboxRows(cutoff, limit),
      new Date(current.getTime() - outboxRetentionMs),
      batchSize,
      maxBatches,
    );
  } catch (error) {
    summary.failedSteps.push("outbox");
    log("retention cleanup step failed", {
      step: "outbox",
      name: errorName(error),
    });
  }

  return summary;
}

export type RetentionCleanupHandle = {
  stop: () => Promise<void>;
};

export function startRetentionCleanup({
  intervalMs,
  ...deps
}: RetentionDeps & { intervalMs: number }): RetentionCleanupHandle {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;
  const log = deps.log ?? (() => {});

  const tick = async () => {
    try {
      const summary = await cleanupRetention(deps);
      if (summary.webhookEventsDeleted > 0 || summary.outboxDeleted > 0) {
        log("retention cleanup complete", { ...summary });
      }
    } catch (error) {
      log("retention cleanup failed", { name: errorName(error) });
    } finally {
      if (!stopped) {
        timer = setTimeout(() => {
          inFlight = tick();
        }, intervalMs);
      }
    }
  };

  // Start after one interval so startup and migrations are not contended.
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
