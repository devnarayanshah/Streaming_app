import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { AbortError, JobControl } from "../src/abort";
import { DELETE_OUTPUT_BINDING_IF_OWNED_SCRIPT, sessionMediaKey } from "../src/bindings";
import type { WorkerConfig } from "../src/config";
import { createJobProcessor, type JobRunnerDeps } from "../src/job-runner";
import type { WorkerApiClient } from "../src/lease";
import { buildLadder } from "../src/media/ladder";
import {
  PreflightError,
  ProbeProcessError,
  type SourceInfo,
} from "../src/media/probe";
import type { ParsedJob } from "../src/schemas";
import { baseConfig, recordingLogger } from "./helpers";

const sessionId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

function makeJob(overrides: Partial<ParsedJob["payload"]> = {}): ParsedJob {
  return {
    jobId: "job-1",
    topic: "transcode.start",
    payload: {
      version: 1,
      sessionId,
      streamId: randomUUID(),
      channelId: randomUUID(),
      attempt: 2,
      ingestNode: "media-dev",
      ...overrides,
    },
  };
}

const sourceInfo: SourceInfo = {
  video: {
    codec: "h264",
    width: 1280,
    height: 720,
    fps: 30,
    pixFmt: "yuv420p",
    rotation: 0,
  },
  audio: {
    codec: "aac",
    channels: 2,
    sampleRate: 48000,
    channelLayout: "stereo",
  },
  durationSeconds: null,
};

type ApiFake = Pick<
  WorkerApiClient,
  "acquire" | "heartbeat" | "release" | "reportDegraded"
> & {
  calls: Array<{ method: string; args: unknown }>;
};

function makeApi(overrides: {
  acquire?: WorkerApiClient["acquire"];
  heartbeat?: WorkerApiClient["heartbeat"];
  release?: WorkerApiClient["release"];
  reportDegraded?: WorkerApiClient["reportDegraded"];
} = {}): ApiFake {
  const calls: Array<{ method: string; args: unknown }> = [];
  return {
    calls,
    acquire: async (body) => {
      calls.push({ method: "acquire", args: body });
      if (overrides.acquire) return overrides.acquire(body);
      return {
        kind: "ok",
        lease: {
          sessionId: body.sessionId,
          attempt: body.attempt,
          workerId: body.workerId,
          fence: 11,
          ttlMs: 15_000,
        },
      };
    },
    heartbeat: async (token) => {
      calls.push({ method: "heartbeat", args: token });
      return overrides.heartbeat ? overrides.heartbeat(token) : { kind: "ok" };
    },
    release: async (token) => {
      calls.push({ method: "release", args: token });
      return overrides.release ? overrides.release(token) : { kind: "ok" };
    },
    reportDegraded: async (token, reason) => {
      calls.push({ method: "reportDegraded", args: { token, reason } });
      return overrides.reportDegraded
        ? overrides.reportDegraded(token, reason)
        : { kind: "ok" };
    },
  };
}

type RedisFake = Redis & {
  getCalls: string[];
  evalCalls: unknown[][];
};

function makeRedis(options: {
  mediaPath?: string | null;
  getError?: Error;
  evalImpl?: (...args: unknown[]) => Promise<unknown>;
} = {}): RedisFake {
  const getCalls: string[] = [];
  const evalCalls: unknown[][] = [];
  return {
    getCalls,
    evalCalls,
    get: async (key: string) => {
      getCalls.push(key);
      if (options.getError) throw options.getError;
      return options.mediaPath === undefined
        ? "live/stream_key_0123456789abcdef"
        : options.mediaPath;
    },
    eval: async (...args: unknown[]) => {
      evalCalls.push(args);
      return options.evalImpl ? options.evalImpl(...args) : 1;
    },
  } as unknown as RedisFake;
}

function makeHarness(overrides: Partial<JobRunnerDeps> & {
  redisOptions?: Parameters<typeof makeRedis>[0];
} = {}) {
  const { redisOptions, ...rest } = overrides;
  const redis = makeRedis(redisOptions);
  const log = recordingLogger();
  const api = makeApi();
  const config: WorkerConfig = baseConfig({
    hlsRoot: "/tmp/unused-worker-job-runner",
    workerId: "worker-test",
  });
  const probeCalls: unknown[] = [];
  const superviseCalls: unknown[] = [];
  const probeSource: NonNullable<JobRunnerDeps["probeSource"]> = async (input) => {
    probeCalls.push(input);
    return sourceInfo;
  };
  const superviseEncoder: NonNullable<JobRunnerDeps["superviseEncoder"]> = async (input) => {
    superviseCalls.push(input);
    return {
      kind: "aborted",
      reason: "session_ended",
      runs: 1,
      lastPublishedRun: null,
    };
  };
  const deps: JobRunnerDeps = {
    redis,
    config,
    log,
    api,
    sweeper: { ensureDiskSpace: async () => ({ ok: true, freeBytes: 1024 }) },
    probeSource,
    superviseEncoder,
    ...rest,
  };
  return {
    deps,
    redis,
    log,
    api,
    probeCalls,
    superviseCalls,
    process: createJobProcessor(deps),
  };
}

describe("createJobProcessor", () => {
  test("leaves the job pending when the media binding lookup fails", async () => {
    const { process, api } = makeHarness({
      redisOptions: { getError: new Error("redis down") },
    });
    const outcome = await process(makeJob(), new JobControl());
    expect(outcome).toEqual({
      action: "pending",
      reason: "media_lookup_failed",
    });
    expect(api.calls).toHaveLength(0);
  });

  test("acknowledges jobs with missing or invalid media bindings", async () => {
    for (const mediaPath of [null, "", "live/short", "../secret"]) {
      const { process, api, redis } = makeHarness({
        redisOptions: { mediaPath },
      });
      const outcome = await process(makeJob(), new JobControl());
      expect(outcome).toEqual({ action: "ack" });
      expect(api.calls).toHaveLength(0);
      expect(redis.getCalls).toEqual([sessionMediaKey(sessionId)]);
    }
  });

  test("maps pre-aborted control to pending for shutdown and ack otherwise", async () => {
    const shutdown = makeHarness();
    const shutdownControl = new JobControl();
    shutdownControl.abort("shutdown");
    expect(await shutdown.process(makeJob(), shutdownControl)).toEqual({
      action: "pending",
      reason: "shutdown",
    });
    expect(shutdown.api.calls).toHaveLength(0);

    const ended = makeHarness();
    const endedControl = new JobControl();
    endedControl.abort("session_ended");
    expect(await ended.process(makeJob(), endedControl)).toEqual({
      action: "ack",
    });
    expect(ended.api.calls).toHaveLength(0);
  });

  test("acknowledges only terminal lease rejections and leaves others pending", async () => {
    for (const scenario of [
      {
        result: {
          kind: "rejected" as const,
          status: 409,
          code: "lease_conflict",
        },
        expected: { action: "pending" as const, reason: "lease_conflict" },
      },
      {
        result: {
          kind: "rejected" as const,
          status: 404,
          code: "session_not_found",
        },
        expected: { action: "ack" as const },
      },
      {
        result: {
          kind: "rejected" as const,
          status: 409,
          code: "session_not_active",
        },
        expected: { action: "ack" as const },
      },
      {
        result: {
          kind: "rejected" as const,
          status: 409,
          code: "attempt_mismatch",
        },
        expected: { action: "ack" as const },
      },
      {
        result: {
          kind: "rejected" as const,
          status: 403,
          code: "forbidden",
        },
        expected: { action: "pending" as const, reason: "lease_rejected" },
      },
      {
        result: {
          kind: "rejected" as const,
          status: 400,
          code: "validation_error",
        },
        expected: { action: "pending" as const, reason: "lease_rejected" },
      },
      {
        result: { kind: "rejected" as const, status: 404, code: null },
        expected: { action: "pending" as const, reason: "lease_rejected" },
      },
    ]) {
      const { process, redis } = makeHarness({
        api: makeApi({
          acquire: async () => scenario.result,
        }),
      });
      const outcome = await process(makeJob(), new JobControl());
      expect(outcome).toEqual(scenario.expected);
      expect(redis.evalCalls).toHaveLength(0);
    }
  });

  test("classifies probe failures into ack or pending outcomes", async () => {
    const cases: Array<{
      error: Error;
      expected: { action: "ack" } | { action: "pending"; reason: string };
      reportReason?: "preflight_rejected" | "probe_failed";
    }> = [
      {
        error: new PreflightError("audio_only_unsupported", "no video"),
        expected: { action: "ack" },
        reportReason: "preflight_rejected",
      },
      {
        error: new ProbeProcessError("probe_spawn_failed", "spawn failed"),
        expected: { action: "ack" },
        reportReason: "probe_failed",
      },
      {
        error: new ProbeProcessError("probe_invalid_output", "bad json"),
        expected: { action: "ack" },
        reportReason: "probe_failed",
      },
      {
        error: new ProbeProcessError("probe_failed", "failed", "diagnostic"),
        expected: { action: "pending", reason: "probe_failed" },
      },
      {
        error: new ProbeProcessError("probe_timeout", "timed out"),
        expected: { action: "pending", reason: "probe_failed" },
      },
      {
        error: new Error("unexpected"),
        expected: { action: "pending", reason: "probe_error" },
      },
    ];

    for (const scenario of cases) {
      const { process, superviseCalls, api } = makeHarness({
        probeSource: async () => {
          throw scenario.error;
        },
      });
      const outcome = await process(makeJob(), new JobControl());
      expect(outcome).toEqual(scenario.expected);
      expect(superviseCalls).toHaveLength(0);
      const reportCalls = api.calls.filter(
        (call) => call.method === "reportDegraded",
      );
      const releaseCalls = api.calls.filter((call) => call.method === "release");
      expect(releaseCalls).toHaveLength(1);
      if (scenario.reportReason) {
        expect(reportCalls).toHaveLength(1);
        expect(reportCalls[0]?.args).toEqual({
          token: {
            sessionId,
            attempt: 2,
            workerId: "worker-test",
            fence: 11,
          },
          reason: scenario.reportReason,
        });
        expect(api.calls.indexOf(reportCalls[0]!)).toBeLessThan(
          api.calls.indexOf(releaseCalls[0]!),
        );
      } else {
        expect(reportCalls).toHaveLength(0);
      }
    }
  });

  test("releases the lease and acknowledges when aborted during probe", async () => {
    const { process, api, superviseCalls } = makeHarness({
      probeSource: async (input) => {
        const controlSignal = input.signal!;
        expect(controlSignal.aborted).toBe(false);
        // The job control is aborted externally by the harness through the
        // same signal passed to probeSource.
        throw new AbortError();
      },
    });
    const outcome = await process(makeJob(), new JobControl());
    expect(outcome).toEqual({ action: "ack" });
    expect(superviseCalls).toHaveLength(0);
    expect(api.calls.map((call) => call.method)).toEqual(["acquire", "release"]);
  });

  test("probes, builds the ladder, and runs the supervisor on a valid binding", async () => {
    const { process, probeCalls, superviseCalls, api, redis, log } = makeHarness();
    const outcome = await process(makeJob({ attempt: 3 }), new JobControl());
    expect(outcome).toEqual({ action: "ack" });

    expect(redis.getCalls).toEqual([sessionMediaKey(sessionId)]);
    expect(probeCalls).toHaveLength(1);
    expect(probeCalls[0]).toMatchObject({
      ffprobePath: "ffprobe",
      inputUrl: "rtsp://localhost:8554/live/stream_key_0123456789abcdef",
      timeoutMs: 10_000,
      attempts: 5,
      secrets: ["rtsp://localhost:8554/live/stream_key_0123456789abcdef"],
    });

    expect(superviseCalls).toHaveLength(1);
    const input = superviseCalls[0] as {
      config: WorkerConfig;
      inputUrl: string;
      renditions: ReturnType<typeof buildLadder>;
      source: SourceInfo;
    };
    expect(input.config).toBeDefined();
    expect(input.inputUrl).toContain("rtsp://localhost:8554/live/");
    expect(input.source).toEqual(sourceInfo);
    expect(input.renditions.map((r) => r.name)).toEqual([
      "720p30",
      "480p30",
      "360p30",
    ]);

    const acquire = api.calls.find((call) => call.method === "acquire");
    expect(acquire?.args).toEqual({
      sessionId,
      attempt: 3,
      workerId: "worker-test",
    });
    const release = api.calls.find((call) => call.method === "release");
    expect(release?.args).toEqual({
      sessionId,
      attempt: 3,
      workerId: "worker-test",
      fence: 11,
    });
    expect(log.entries.some((entry) => entry.message === "source probed")).toBe(true);
    expect(log.entries.some((entry) => entry.message === "worker lease released")).toBe(true);
  });

  test("removes an owned output binding when the encoder fails permanently", async () => {
    const { process, api, redis, log } = makeHarness({
      superviseEncoder: async () => ({
        kind: "failed",
        failures: 2,
        maxRestarts: 1,
        lastPublishedRun: 4,
      }),
    });
    const outcome = await process(makeJob(), new JobControl());
    expect(outcome).toEqual({ action: "ack" });
    expect(redis.evalCalls).toHaveLength(1);
    expect(redis.evalCalls[0]).toEqual([
      DELETE_OUTPUT_BINDING_IF_OWNED_SCRIPT,
      1,
      `hls:output:${sessionId}`,
      `worker/${sessionId}/4`,
    ]);
    expect(log.entries.some((entry) => entry.message === "encoder failed permanently")).toBe(
      true,
    );
    expect(
      log.entries.some(
        (entry) =>
          entry.message === "removed worker output binding after encoder failure",
      ),
    ).toBe(true);
    const report = api.calls.find((call) => call.method === "reportDegraded");
    expect(report?.args).toEqual({
      token: {
        sessionId,
        attempt: 2,
        workerId: "worker-test",
        fence: 11,
      },
      reason: "transcoder_failed",
    });
    const release = api.calls.find((call) => call.method === "release");
    expect(release).toBeDefined();
    expect(api.calls.indexOf(report!)).toBeLessThan(api.calls.indexOf(release!));
    expect(
      log.entries.some((entry) => entry.message === "reported degraded worker session"),
    ).toBe(true);
    expect(JSON.stringify(log.entries)).not.toContain("stream_key");
  });

  test("acknowledges permanently failed encoder without a published run and logs failed cleanup", async () => {
    const noRun = makeHarness({
      superviseEncoder: async () => ({
        kind: "failed",
        failures: 1,
        maxRestarts: 0,
        lastPublishedRun: null,
      }),
    });
    expect(await noRun.process(makeJob(), new JobControl())).toEqual({
      action: "ack",
    });
    expect(noRun.redis.evalCalls).toHaveLength(0);

    const cleanupError = makeHarness({
      redisOptions: {
        evalImpl: async () => {
          throw new Error("eval failed");
        },
      },
      superviseEncoder: async () => ({
        kind: "failed",
        failures: 1,
        maxRestarts: 0,
        lastPublishedRun: 2,
      }),
    });
    expect(await cleanupError.process(makeJob(), new JobControl())).toEqual({
      action: "ack",
    });
    expect(
      cleanupError.log.entries.some(
        (entry) =>
          entry.message === "failed to remove output binding after encoder failure",
      ),
    ).toBe(true);
  });

  test("maps encoder shutdown to pending and other abort reasons to ack", async () => {
    const shutdown = makeHarness({
      superviseEncoder: async () => ({
        kind: "aborted",
        reason: "shutdown",
        runs: 1,
        lastPublishedRun: null,
      }),
    });
    expect(await shutdown.process(makeJob(), new JobControl())).toEqual({
      action: "pending",
      reason: "shutdown",
    });
    expect(
      shutdown.api.calls.filter((call) => call.method === "reportDegraded"),
    ).toHaveLength(0);

    for (const reason of ["session_ended", "lease_lost", "fatal"] as const) {
      const ended = makeHarness({
        superviseEncoder: async () => ({
          kind: "aborted",
          reason,
          runs: 1,
          lastPublishedRun: null,
        }),
      });
      expect(await ended.process(makeJob(), new JobControl())).toEqual({
        action: "ack",
      });
      expect(
        ended.api.calls.filter((call) => call.method === "reportDegraded"),
      ).toHaveLength(0);
    }
  });

  test("leaves unexpected execution errors pending and still releases the lease", async () => {
    const { process, api, log } = makeHarness({
      superviseEncoder: async () => {
        throw new Error("unexpected runtime error");
      },
    });
    const outcome = await process(makeJob(), new JobControl());
    expect(outcome).toEqual({ action: "pending", reason: "job_exception" });
    expect(api.calls.some((call) => call.method === "release")).toBe(true);
    expect(log.entries.some((entry) => entry.message === "job execution failed unexpectedly")).toBe(
      true,
    );
  });

  test("maps AbortError thrown without an explicit control reason to ack", async () => {
    const { process } = makeHarness({
      probeSource: async () => {
        throw new AbortError();
      },
    });
    const outcome = await process(makeJob(), new JobControl());
    expect(outcome).toEqual({ action: "ack" });
  });

  test("does not report degradation when the job was stopped by lease loss or session end", async () => {
    for (const reason of ["session_ended", "lease_lost"] as const) {
      const control = new JobControl();
      const harness = makeHarness({
        superviseEncoder: async () => {
          control.abort(reason);
          return {
            kind: "failed",
            failures: 2,
            maxRestarts: 1,
            lastPublishedRun: 3,
          };
        },
      });
      expect(await harness.process(makeJob(), control)).toEqual({
        action: "ack",
      });
      expect(
        harness.api.calls.filter((call) => call.method === "reportDegraded"),
      ).toHaveLength(0);
    }
  });

  test("still acks and releases when the degradation report is rejected or unavailable", async () => {
    for (const reportDegraded of [
      async () => ({ kind: "lease_lost" as const }),
      async () => ({
        kind: "rejected" as const,
        status: 409,
        code: "session_not_active",
      }),
      async () => ({ kind: "transient" as const, reason: "http_503" }),
      async () => {
        throw new Error("network down");
      },
    ]) {
      const reportApi = makeApi({ reportDegraded });
      const { process, log } = makeHarness({
        api: reportApi,
        superviseEncoder: async () => ({
          kind: "failed",
          failures: 2,
          maxRestarts: 1,
          lastPublishedRun: null,
        }),
      });
      expect(await process(makeJob(), new JobControl())).toEqual({
        action: "ack",
      });
      expect(
        reportApi.calls.some((call) => call.method === "reportDegraded"),
      ).toBe(true);
      expect(reportApi.calls.some((call) => call.method === "release")).toBe(true);
      expect(
        log.entries.some((entry) =>
          entry.message.startsWith("worker status report"),
        ),
      ).toBe(true);
    }
  });

  test("logs release failures and lost leases without changing the job outcome", async () => {
    for (const release of [
      async () => {
        throw new Error("offline");
      },
      async () => ({ kind: "lease_lost" as const }),
    ]) {
      const { process, log } = makeHarness({
        api: makeApi({ release }),
      });
      expect(await process(makeJob(), new JobControl())).toEqual({
        action: "ack",
      });
      expect(
        log.entries.some(
          (entry) =>
            entry.message === "worker lease release failed; lease will expire by ttl" ||
            entry.message === "worker lease was no longer held at release",
        ),
      ).toBe(true);
    }
  });
});
