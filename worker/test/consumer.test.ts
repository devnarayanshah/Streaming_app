import { describe, expect, test } from "bun:test";
import { JobControl } from "../src/abort";
import {
  JOB_STREAM_KEY,
  StreamConsumer,
  WORKER_GROUP,
  extractAutoclaimResult,
  extractReadEntries,
  type ConsumerBlockingRedis,
  type ConsumerCommandRedis,
  type JobOutcome,
  type ProcessJob,
} from "../src/consumer";
import type { ParsedJob } from "../src/schemas";
import { deferred, recordingLogger, waitFor } from "./helpers";

const sessionId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const streamId = "00000000-0000-4000-8000-000000000001";
const channelId = "00000000-0000-4000-8000-000000000002";

function job(jobId: string): ParsedJob {
  return {
    jobId,
    topic: "transcode.start",
    payload: {
      version: 1,
      sessionId,
      streamId,
      channelId,
      attempt: 1,
      ingestNode: "media-dev",
    },
  };
}

function fieldsFor(jobValue: ParsedJob): string[] {
  return [
    "jobId",
    jobValue.jobId,
    "topic",
    jobValue.topic,
    "payload",
    JSON.stringify(jobValue.payload),
  ];
}

function streamReply(entries: Array<[string, string[]]>) {
  return [[JOB_STREAM_KEY, entries]];
}

describe("consumer reply extraction", () => {
  test("extracts string and Buffer stream entries", () => {
    expect(extractReadEntries(null)).toEqual([]);
    expect(extractReadEntries([["stream", null]])).toEqual([]);
    expect(
      extractReadEntries([
        [
          "stream:jobs",
          [
            ["1-0", ["a", "b"]],
            [Buffer.from("2-0"), [Buffer.from("c"), Buffer.from("d")]],
            ["malformed"],
          ],
        ],
        ["bad"],
      ]),
    ).toEqual([
      { id: "1-0", fields: ["a", "b"] },
      { id: "2-0", fields: [Buffer.from("c"), Buffer.from("d")] },
    ]);
  });

  test("extracts autoclaim cursors and entries", () => {
    expect(extractAutoclaimResult(null)).toEqual({
      nextCursor: "0-0",
      entries: [],
    });
    expect(
      extractAutoclaimResult([
        Buffer.from("42-0"),
        [
          ["1-0", ["a", "b"]],
          [Buffer.from("2-0"), [Buffer.from("c"), Buffer.from("d")]],
        ],
        [],
      ]),
    ).toEqual({
      nextCursor: "42-0",
      entries: [
        { id: "1-0", fields: ["a", "b"] },
        {
          id: "2-0",
          fields: [Buffer.from("c"), Buffer.from("d")],
        },
      ],
    });
  });
});

describe("StreamConsumer", () => {
  test("ignores BUSYGROUP and propagates other xgroup errors", async () => {
    const log = recordingLogger();
    const busy = new StreamConsumer({
      command: {
        xgroup: async () => {
          throw new Error("BUSYGROUP Consumer Group name already exists");
        },
        xreadgroup: async () => null,
        xautoclaim: async () => ["0-0", []],
        xack: async () => 1,
      } as unknown as ConsumerCommandRedis,
      blocking: {
        xreadgroup: async () => null,
      } as unknown as ConsumerBlockingRedis,
      workerId: "worker-a",
      processJob: async () => ({ action: "ack" }),
      log,
      blockMs: 10,
      reclaimMinIdleMs: 10,
    });
    const busyRun = busy.run();
    busy.stop();
    await busyRun;

    const failing = new StreamConsumer({
      command: {
        xgroup: async () => {
          throw new Error("NOGROUP");
        },
      } as unknown as ConsumerCommandRedis,
      blocking: {
        xreadgroup: async () => null,
      } as unknown as ConsumerBlockingRedis,
      workerId: "worker-a",
      processJob: async () => ({ action: "ack" }),
      log,
      blockMs: 10,
      reclaimMinIdleMs: 10,
    });
    await expect(failing.run()).rejects.toThrow("NOGROUP");
  });

  test("drains own pending entries, reads new entries, and ACKs only acknowledged outcomes", async () => {
    const log = recordingLogger();
    const processCalls: string[] = [];
    const acks: Array<[string, string, string]> = [];
    const xgroupCalls: unknown[][] = [];
    const xreadgroupCalls: unknown[][] = [];
    const xautoclaimCalls: unknown[][] = [];
    let consumer: StreamConsumer;
    let blockingReads = 0;

    const processJob: ProcessJob = async (parsed) => {
      processCalls.push(parsed.jobId);
      if (parsed.jobId === "pending-outcome") {
        consumer.stop();
        return { action: "pending", reason: "probe_failed" };
      }
      return { action: "ack" };
    };

    const command = {
      xgroup: async (...args: unknown[]) => {
        xgroupCalls.push(args);
        return "OK";
      },
      xreadgroup: async (...args: unknown[]) => {
        xreadgroupCalls.push(args);
        if (args[args.length - 1] === "0") {
          return streamReply([["1-0", fieldsFor(job("own-pending"))]]);
        }
        return null;
      },
      xautoclaim: async (...args: unknown[]) => {
        xautoclaimCalls.push(args);
        return ["0-0", []];
      },
      xack: async (...args: unknown[]) => {
        acks.push(args as [string, string, string]);
        return 1;
      },
    } as unknown as ConsumerCommandRedis;

    const blocking = {
      xreadgroup: async (...args: unknown[]) => {
        xreadgroupCalls.push(["blocking", ...args]);
        blockingReads += 1;
        return streamReply([
          ["2-0", fieldsFor(job("new-ack"))],
          ["3-0", ["jobId", "malformed-only"]],
          ["4-0", fieldsFor(job("pending-outcome"))],
        ]);
      },
    } as unknown as ConsumerBlockingRedis;

    consumer = new StreamConsumer({
      command,
      blocking,
      workerId: "worker-a",
      processJob,
      log,
      blockMs: 25,
      reclaimMinIdleMs: 50,
    });

    await consumer.run();

    expect(consumer.isStopping).toBe(true);
    expect(xgroupCalls).toEqual([
      ["CREATE", JOB_STREAM_KEY, WORKER_GROUP, "0", "MKSTREAM"],
    ]);
    expect(
      xreadgroupCalls.filter((call) => call[0] !== "blocking"),
    ).toEqual([
      ["GROUP", WORKER_GROUP, "worker-a", "STREAMS", JOB_STREAM_KEY, "0"],
    ]);
    expect(xautoclaimCalls.length).toBeGreaterThanOrEqual(1);
    expect(xautoclaimCalls[0]).toEqual([
      JOB_STREAM_KEY,
      WORKER_GROUP,
      "worker-a",
      50,
      "0-0",
      "COUNT",
      10,
    ]);
    expect(
      xreadgroupCalls.find((call) => call[0] === "blocking"),
    ).toEqual([
      "blocking",
      "GROUP",
      WORKER_GROUP,
      "worker-a",
      "COUNT",
      1,
      "BLOCK",
      25,
      "STREAMS",
      JOB_STREAM_KEY,
      ">",
    ]);
    expect(blockingReads).toBeGreaterThanOrEqual(1);
    expect(processCalls).toEqual(["own-pending", "new-ack", "pending-outcome"]);
    expect(acks).toEqual([
      [JOB_STREAM_KEY, WORKER_GROUP, "1-0"],
      [JOB_STREAM_KEY, WORKER_GROUP, "2-0"],
      [JOB_STREAM_KEY, WORKER_GROUP, "3-0"],
    ]);
    expect(
      log.entries.some(
        (entry) =>
          entry.message === "dropping malformed job entry" &&
          entry.meta.streamId === "3-0",
      ),
    ).toBe(true);
    expect(
      log.entries.some(
        (entry) =>
          entry.message === "leaving job pending" &&
          entry.meta.jobId === "pending-outcome" &&
          entry.meta.reason === "probe_failed",
      ),
    ).toBe(true);
  });

  test("reclaims stale pending entries across cursor pages before reading new entries", async () => {
    const log = recordingLogger();
    const acks: string[] = [];
    const cursors: unknown[] = [];
    const processed: string[] = [];
    let consumer: StreamConsumer;
    let claimPage = 0;

    const command = {
      xgroup: async () => "OK",
      xreadgroup: async () => null,
      xautoclaim: async (...args: unknown[]) => {
        cursors.push(args[4]);
        claimPage += 1;
        if (claimPage === 1) {
          return [
            "42-0",
            [["10-0", fieldsFor(job("reclaimed-1"))]],
            [],
          ];
        }
        return [
          "0-0",
          [["11-0", fieldsFor(job("reclaimed-2"))]],
          ["deleted-id"],
        ];
      },
      xack: async (_stream: string, _group: string, id: string) => {
        acks.push(id);
        return 1;
      },
    } as unknown as ConsumerCommandRedis;

    const blocking = {
      xreadgroup: async () => {
        throw new Error("blocking read should not run after stop");
      },
    } as unknown as ConsumerBlockingRedis;

    const processJob: ProcessJob = async (parsed) => {
      processed.push(parsed.jobId);
      if (parsed.jobId === "reclaimed-2") consumer.stop();
      return { action: "ack" };
    };

    consumer = new StreamConsumer({
      command,
      blocking,
      workerId: "worker-b",
      processJob,
      log,
      blockMs: 10,
      reclaimMinIdleMs: 500,
    });

    await consumer.run();
    expect(cursors).toEqual(["0-0", "42-0"]);
    expect(processed).toEqual(["reclaimed-1", "reclaimed-2"]);
    expect(acks).toEqual(["10-0", "11-0"]);
  });

  test("treats processor throws as pending, logs job_error, and does not ACK", async () => {
    const log = recordingLogger();
    const acks: string[] = [];
    let consumer: StreamConsumer;
    let blockingReads = 0;

    const command = {
      xgroup: async () => "OK",
      xreadgroup: async () => null,
      xautoclaim: async () => ["0-0", []],
      xack: async (_stream: string, _group: string, id: string) => {
        acks.push(id);
        return 1;
      },
    } as unknown as ConsumerCommandRedis;

    const blocking = {
      xreadgroup: async () => {
        blockingReads += 1;
        return streamReply([["20-0", fieldsFor(job("throws"))]]);
      },
    } as unknown as ConsumerBlockingRedis;

    consumer = new StreamConsumer({
      command,
      blocking,
      workerId: "worker-a",
      processJob: async () => {
        consumer.stop();
        throw new Error("processor exploded");
      },
      log,
      blockMs: 10,
      reclaimMinIdleMs: 10,
    });

    await consumer.run();
    expect(blockingReads).toBe(1);
    expect(acks).toEqual([]);
    expect(
      log.entries.some(
        (entry) =>
          entry.message === "job processor threw unexpectedly" &&
          entry.meta.jobId === "throws" &&
          entry.meta.errorName === "Error",
      ),
    ).toBe(true);
    expect(
      log.entries.some(
        (entry) =>
          entry.message === "leaving job pending" &&
          entry.meta.reason === "job_error",
      ),
    ).toBe(true);
  });

  test("logs blocking read errors and exits promptly when stopped", async () => {
    const log = recordingLogger();
    let disconnectCalls = 0;
    const command = {
      xgroup: async () => "OK",
      xreadgroup: async () => null,
      xautoclaim: async () => ["0-0", []],
      xack: async () => 1,
    } as unknown as ConsumerCommandRedis;
    const blocking = {
      xreadgroup: async () => {
        throw new Error("read failed");
      },
      disconnect: () => {
        disconnectCalls += 1;
      },
    } as unknown as ConsumerBlockingRedis;

    const consumer = new StreamConsumer({
      command,
      blocking,
      workerId: "worker-a",
      processJob: async () => ({ action: "ack" }),
      log,
      blockMs: 10,
      reclaimMinIdleMs: 10,
    });
    const runPromise = consumer.run();
    await waitFor(() =>
      log.entries.some((entry) => entry.message === "job stream read failed; retrying"),
    );
    consumer.stop();
    await runPromise;
    expect(disconnectCalls).toBe(1);
  });

  test("stop aborts the active job control with shutdown", async () => {
    const log = recordingLogger();
    const started = deferred<JobControl>();
    const command = {
      xgroup: async () => "OK",
      xreadgroup: async () => null,
      xautoclaim: async () => ["0-0", []],
      xack: async () => 1,
    } as unknown as ConsumerCommandRedis;
    const blocking = {
      xreadgroup: async () =>
        streamReply([["30-0", fieldsFor(job("active"))]]),
    } as unknown as ConsumerBlockingRedis;

    let consumer: StreamConsumer;
    const processJob: ProcessJob = async (_parsed, control) => {
      started.resolve(control);
      return await new Promise<JobOutcome>((resolve) => {
        control.signal.addEventListener(
          "abort",
          () => resolve({ action: "pending", reason: "shutdown" }),
          { once: true },
        );
      });
    };

    consumer = new StreamConsumer({
      command,
      blocking,
      workerId: "worker-a",
      processJob,
      log,
      blockMs: 10,
      reclaimMinIdleMs: 10,
    });

    const runPromise = consumer.run();
    const control = await started.promise;
    consumer.stop();
    await runPromise;

    expect(control.signal.aborted).toBe(true);
    expect(control.reason).toBe("shutdown");
  });

  test("tolerates xack failures without throwing", async () => {
    const log = recordingLogger();
    let consumer: StreamConsumer;
    const command = {
      xgroup: async () => "OK",
      xreadgroup: async () => null,
      xautoclaim: async () => ["0-0", []],
      xack: async () => {
        throw new Error("ack failed");
      },
    } as unknown as ConsumerCommandRedis;
    const blocking = {
      xreadgroup: async () =>
        streamReply([["40-0", fieldsFor(job("ack-fails"))]]),
    } as unknown as ConsumerBlockingRedis;

    consumer = new StreamConsumer({
      command,
      blocking,
      workerId: "worker-a",
      processJob: async () => {
        consumer.stop();
        return { action: "ack" };
      },
      log,
      blockMs: 10,
      reclaimMinIdleMs: 10,
    });

    await consumer.run();
    expect(
      log.entries.some(
        (entry) =>
          entry.message === "failed to ack stream entry" &&
          entry.meta.streamId === "40-0",
      ),
    ).toBe(true);
  });
});
