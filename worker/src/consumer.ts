import type Redis from "ioredis";
import { AbortError, abortableDelay, JobControl } from "./abort";
import type { Logger } from "./logger";
import { parseJobEntry, type ParsedJob } from "./schemas";

export const JOB_STREAM_KEY = "stream:jobs";
export const WORKER_GROUP = "workers";

export type StreamEntry = {
  id: string;
  fields: unknown;
};

export type JobOutcome =
  | { action: "ack" }
  | { action: "pending"; reason: string };

export type ProcessJob = (
  job: ParsedJob,
  control: JobControl,
) => Promise<JobOutcome>;

export type ConsumerCommandRedis = Pick<
  Redis,
  "xgroup" | "xreadgroup" | "xautoclaim" | "xack"
>;

export type ConsumerBlockingRedis = Pick<Redis, "xreadgroup"> & {
  disconnect?: () => void;
};

export type StreamConsumerOptions = {
  command: ConsumerCommandRedis;
  blocking: ConsumerBlockingRedis;
  workerId: string;
  processJob: ProcessJob;
  log: Logger;
  group?: string;
  streamKey?: string;
  blockMs: number;
  reclaimMinIdleMs: number;
};

function messageFromError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function entryFromMessage(message: unknown): StreamEntry | null {
  if (!Array.isArray(message) || message.length < 2) return null;
  const id = message[0];
  if (typeof id !== "string" && !(id instanceof Uint8Array)) return null;
  return {
    id: typeof id === "string" ? id : Buffer.from(id).toString("utf8"),
    fields: message[1],
  };
}

// XREADGROUP returns [[streamKey, [[id, fields], ...]]] (or null on timeout).
export function extractReadEntries(raw: unknown): StreamEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: StreamEntry[] = [];
  for (const stream of raw) {
    if (!Array.isArray(stream) || stream.length < 2) continue;
    const messages = stream[1];
    if (!Array.isArray(messages)) continue;
    for (const message of messages) {
      const entry = entryFromMessage(message);
      if (entry) entries.push(entry);
    }
  }
  return entries;
}

// XAUTOCLAIM returns [nextCursor, [[id, fields], ...], deletedIds].
export function extractAutoclaimResult(raw: unknown): {
  nextCursor: string;
  entries: StreamEntry[];
} {
  if (!Array.isArray(raw)) return { nextCursor: "0-0", entries: [] };
  const nextCursorRaw = raw[0];
  const nextCursor =
    typeof nextCursorRaw === "string"
      ? nextCursorRaw
      : nextCursorRaw instanceof Uint8Array
        ? Buffer.from(nextCursorRaw).toString("utf8")
        : "0-0";
  const entriesRaw = raw[1];
  const entries: StreamEntry[] = [];
  if (Array.isArray(entriesRaw)) {
    for (const message of entriesRaw) {
      const entry = entryFromMessage(message);
      if (entry) entries.push(entry);
    }
  }
  return { nextCursor, entries };
}

export class StreamConsumer {
  private readonly group: string;
  private readonly streamKey: string;
  private readonly consumerName: string;
  private readonly stopController = new AbortController();
  private stopping = false;
  private currentControl: JobControl | null = null;
  private runPromise: Promise<void> | null = null;

  constructor(private readonly options: StreamConsumerOptions) {
    this.group = options.group ?? WORKER_GROUP;
    this.streamKey = options.streamKey ?? JOB_STREAM_KEY;
    this.consumerName = options.workerId;
  }

  get isStopping(): boolean {
    return this.stopping;
  }

  run(): Promise<void> {
    if (!this.runPromise) {
      this.runPromise = this.runLoop();
    }
    return this.runPromise;
  }

  stop(): void {
    if (this.stopping) return;
    this.stopping = true;
    this.stopController.abort();
    this.currentControl?.abort("shutdown");
    try {
      this.options.blocking.disconnect?.();
    } catch {
      // Connection may already be closed.
    }
  }

  private logInfo(message: string, meta?: Record<string, unknown>): void {
    this.options.log.info(message, meta);
  }

  private async ensureGroup(): Promise<void> {
    try {
      await this.options.command.xgroup(
        "CREATE",
        this.streamKey,
        this.group,
        "0",
        "MKSTREAM",
      );
    } catch (error) {
      if (!messageFromError(error).includes("BUSYGROUP")) throw error;
    }
  }

  private async runLoop(): Promise<void> {
    await this.ensureGroup();
    if (!this.stopping) {
      await this.drainOwnPending();
    }

    while (!this.stopping) {
      try {
        await this.reclaimStale();
      } catch (error) {
        if (this.stopping) break;
        this.options.log.warn("stream pending reclaim failed; continuing", {
          errorName: error instanceof Error ? error.name : "unknown",
        });
        try {
          await abortableDelay(1000, this.stopController.signal);
        } catch (delayError) {
          if (delayError instanceof AbortError) break;
          throw delayError;
        }
      }
      if (this.stopping) break;

      let entries: StreamEntry[];
      try {
        const raw = await this.options.blocking.xreadgroup(
          "GROUP",
          this.group,
          this.consumerName,
          "COUNT",
          1,
          "BLOCK",
          this.options.blockMs,
          "STREAMS",
          this.streamKey,
          ">",
        );
        entries = extractReadEntries(raw);
      } catch (error) {
        if (this.stopping) break;
        this.options.log.warn("job stream read failed; retrying", {
          errorName: error instanceof Error ? error.name : "unknown",
        });
        try {
          await abortableDelay(1000, this.stopController.signal);
        } catch (delayError) {
          if (delayError instanceof AbortError) break;
          throw delayError;
        }
        continue;
      }

      for (const entry of entries) {
        if (this.stopping) break;
        await this.processEntry(entry);
      }
    }
  }

  private async drainOwnPending(): Promise<void> {
    let raw: unknown;
    try {
      raw = await this.options.command.xreadgroup(
        "GROUP",
        this.group,
        this.consumerName,
        "STREAMS",
        this.streamKey,
        "0",
      );
    } catch (error) {
      if (!this.stopping) {
        this.options.log.warn("pending job drain failed; continuing", {
          errorName: error instanceof Error ? error.name : "unknown",
        });
      }
      return;
    }

    for (const entry of extractReadEntries(raw)) {
      if (this.stopping) break;
      await this.processEntry(entry);
    }
  }

  private async reclaimStale(): Promise<void> {
    let cursor = "0-0";
    for (let page = 0; page < 100 && !this.stopping; page += 1) {
      const raw = await this.options.command.xautoclaim(
        this.streamKey,
        this.group,
        this.consumerName,
        this.options.reclaimMinIdleMs,
        cursor,
        "COUNT",
        10,
      );
      const { nextCursor, entries } = extractAutoclaimResult(raw);
      for (const entry of entries) {
        if (this.stopping) return;
        await this.processEntry(entry);
      }
      if (!nextCursor || nextCursor === "0-0") break;
      cursor = nextCursor;
    }
  }

  private async processEntry(entry: StreamEntry): Promise<void> {
    const job = parseJobEntry(entry.fields);
    if (!job) {
      const meta = {
        streamId: entry.id,
        stream: this.streamKey,
        group: this.group,
      };
      this.options.log.warn("dropping malformed job entry", meta);
      await this.ack(entry.id);
      return;
    }

    if (this.stopping) return;

    const control = new JobControl();
    this.currentControl = control;
    let outcome: JobOutcome;
    try {
      outcome = await this.options.processJob(job, control);
    } catch (error) {
      this.options.log.error("job processor threw unexpectedly", {
        jobId: job.jobId,
        sessionId: job.payload.sessionId,
        attempt: job.payload.attempt,
        errorName: error instanceof Error ? error.name : "unknown",
      });
      outcome = { action: "pending", reason: "job_error" };
    } finally {
      if (this.currentControl === control) this.currentControl = null;
    }

    if (outcome.action === "ack") {
      await this.ack(entry.id);
    } else {
      this.logInfo("leaving job pending", {
        jobId: job.jobId,
        sessionId: job.payload.sessionId,
        attempt: job.payload.attempt,
        reason: outcome.reason,
      });
    }
  }

  private async ack(entryId: string): Promise<void> {
    try {
      await this.options.command.xack(this.streamKey, this.group, entryId);
    } catch (error) {
      this.options.log.warn("failed to ack stream entry", {
        streamId: entryId,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }
  }
}
