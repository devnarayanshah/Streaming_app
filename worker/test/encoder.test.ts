import { describe, expect, test } from "bun:test";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type Redis from "ioredis";
import { AbortError, JobControl } from "../src/abort";
import type { LeaseKeeper } from "../src/lease";
import { buildLadder } from "../src/media/ladder";
import {
  EncoderProcessError,
  superviseEncoding,
  type EncoderSupervisorDeps,
  type FfmpegRunOptions,
} from "../src/media/encoder";
import {
  ensureSessionRunDirs,
  pathExists,
  masterPlaylistPath,
  readTextIfExists,
  sessionDir,
} from "../src/media/files";
import type { SourceInfo } from "../src/media/probe";
import { baseConfig, cleanupTempDir, makeTempDir, recordingLogger, waitFor } from "./helpers";

const sessionId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const lease = {
  sessionId,
  attempt: 1,
  workerId: "worker-a",
  fence: 5,
  ttlMs: 15_000,
};

function source(width = 1280, height = 720, fps = 30): SourceInfo {
  return {
    video: {
      codec: "h264",
      width,
      height,
      fps,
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
}

function variantPlaylist(mediaSequence = 0): string {
  return [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:2",
    `#EXT-X-MEDIA-SEQUENCE:${mediaSequence}`,
    "#EXT-X-INDEPENDENT-SEGMENTS",
    '#EXT-X-MAP:URI="init.mp4"',
    "#EXTINF:2.000000,",
    "seg_000000.m4s",
    "",
  ].join("\n");
}

async function writeVariantOutput(
  runPath: string,
  variants: number[],
  mediaSequence = 0,
): Promise<void> {
  for (const variant of variants) {
    const dir = join(runPath, String(variant));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "init.mp4"), "init");
    await writeFile(join(dir, "seg_000000.m4s"), "seg");
    await writeFile(join(dir, "index.m3u8"), variantPlaylist(mediaSequence));
  }
}

function runPathFromArgs(args: string[]): string {
  const output = args[args.length - 1]!;
  return output.slice(0, -"/%v/index.m3u8".length);
}

function runNumberFromArgs(args: string[]): number {
  const runPath = runPathFromArgs(args);
  return Number(runPath.slice(runPath.lastIndexOf("/") + 1));
}

function makeKeeper(options: {
  fresh?: () => Promise<boolean>;
  timeline?: string[];
}): LeaseKeeper & { freshCalls: number } {
  const keeper = {
    freshCalls: 0,
    lease,
    async ensureFreshForPublish() {
      keeper.freshCalls += 1;
      options.timeline?.push("renew");
      return options.fresh ? options.fresh() : true;
    },
  };
  return keeper as unknown as LeaseKeeper & { freshCalls: number };
}

function redisStub(
  evalImpl: (...args: unknown[]) => Promise<unknown>,
  timeline?: string[],
): Redis {
  return {
    eval: async (...args: unknown[]) => {
      timeline?.push("binding");
      return evalImpl(...args);
    },
  } as unknown as Redis;
}

function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) {
      reject(new AbortError());
      return;
    }
    signal.addEventListener("abort", () => reject(new AbortError()), {
      once: true,
    });
  });
}

function settle(ms = 30): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function baseDeps(
  overrides: Partial<EncoderSupervisorDeps> & {
    root: string;
    renditions?: ReturnType<typeof buildLadder>;
  },
): Promise<{
  deps: EncoderSupervisorDeps;
  control: JobControl;
  log: ReturnType<typeof recordingLogger>;
  keeper: LeaseKeeper & { freshCalls: number };
}> {
  const control = new JobControl();
  const log = recordingLogger();
  const keeper = makeKeeper({});
  const deps: EncoderSupervisorDeps = {
    config: baseConfig({
      hlsRoot: overrides.root,
      playlistPollIntervalMs: 5,
      progressLogIntervalMs: 10,
      encoderMaxRestarts: 1,
      encoderRestartBackoffMs: 1,
      encoderRestartMaxBackoffMs: 1,
    }),
    redis: redisStub(async () => 1),
    leaseKeeper: keeper,
    control,
    logger: log,
    inputUrl: "rtsp://mediamtx:8554/live/streamkey_0123456789abcdef",
    source: source(),
    renditions: overrides.renditions ?? buildLadder({ width: 1280, height: 720, fps: 30 }),
    sweeper: { ensureDiskSpace: async () => ({ ok: true, freeBytes: 1024 }) },
    ...overrides,
  };
  return { deps, control, log, keeper };
}

describe("superviseEncoding", () => {
  test("publishes master and output binding after lease renewal and variant readiness", async () => {
    const root = await makeTempDir();
    try {
      const timeline: string[] = [];
      const { deps, control } = await baseDeps({ root });
      const keeper = makeKeeper({ timeline });
      deps.leaseKeeper = keeper;
      const evalCalls: unknown[][] = [];
      deps.redis = redisStub(async (...args) => {
        evalCalls.push(args);
        return 1;
      }, timeline);
      const runOptions: FfmpegRunOptions[] = [];
      deps.runFfmpeg = async (options) => {
        runOptions.push(options);
        const runPath = runPathFromArgs(options.args);
        await writeVariantOutput(runPath, [1, 0]);
        return waitForAbort(options.signal);
      };

      const promise = superviseEncoding(deps);
      await waitFor(() => evalCalls.length > 0);
      await waitFor(async () => (await readTextIfExists(masterPlaylistPath(root, sessionId))) !== null);
      control.abort("session_ended");
      const result = await promise;

      expect(result).toEqual({
        kind: "aborted",
        reason: "session_ended",
        runs: 1,
        lastPublishedRun: 1,
      });
      expect(runOptions).toHaveLength(1);
      expect(runOptions[0]!.ffmpegPath).toBe("ffmpeg");
      expect(runOptions[0]!.secrets).toEqual([deps.inputUrl]);
      expect(runOptions[0]!.args).toContain("-var_stream_map");
      expect(timeline.slice(0, 2)).toEqual(["renew", "binding"]);
      expect(keeper.freshCalls).toBeGreaterThan(0);

      const master = await readTextIfExists(masterPlaylistPath(root, sessionId));
      expect(master).toContain("1/0/index.m3u8");
      expect(master).toContain("1/1/index.m3u8");
      expect(master).toContain('CODECS="avc1.64001f,mp4a.40.2"');
      expect(master).toContain("RESOLUTION=1280x720,FRAME-RATE=30.000");

      expect(evalCalls).toHaveLength(1);
      const args = evalCalls[0]!;
      expect(args[1]).toBe(2);
      expect(args[2]).toBe(`worker:lease:${sessionId}`);
      expect(args[3]).toBe(`hls:output:${sessionId}`);
      expect(args[4]).toBe("worker-a");
      expect(args[5]).toBe("1");
      expect(args[6]).toBe("5");
      expect(args[7]).toBe(`worker/${sessionId}/1`);
      expect(args[8]).toBe(String(deps.config.outputTtlSeconds));
    } finally {
      await cleanupTempDir(root);
    }
  });

  test("does not publish master without a fresh lease renewal", async () => {
    const root = await makeTempDir();
    try {
      const { deps, control } = await baseDeps({ root });
      let evalCalls = 0;
      deps.leaseKeeper = makeKeeper({ fresh: async () => false });
      deps.redis = redisStub(async () => {
        evalCalls += 1;
        return 1;
      });
      deps.runFfmpeg = async (options) => {
        await writeVariantOutput(runPathFromArgs(options.args), [0, 1, 2]);
        return waitForAbort(options.signal);
      };

      const promise = superviseEncoding(deps);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(evalCalls).toBe(0);
      expect(await readTextIfExists(masterPlaylistPath(root, sessionId))).toBeNull();
      control.abort("session_ended");
      const result = await promise;
      expect(result).toEqual({
        kind: "aborted",
        reason: "session_ended",
        runs: 1,
        lastPublishedRun: null,
      });
    } finally {
      await cleanupTempDir(root);
    }
  });

  test("aborts with lease_lost when the output binding CAS rejects ownership", async () => {
    const root = await makeTempDir();
    try {
      const { deps, control } = await baseDeps({ root });
      let evalCalls = 0;
      deps.redis = redisStub(async () => {
        evalCalls += 1;
        return 0;
      });
      deps.runFfmpeg = async (options) => {
        await writeVariantOutput(runPathFromArgs(options.args), [0, 1, 2]);
        return waitForAbort(options.signal);
      };

      const promise = superviseEncoding(deps);
      await waitFor(() => control.signal.aborted);
      expect(control.reason).toBe("lease_lost");
      expect(evalCalls).toBe(1);
      const result = await promise;
      expect(result).toEqual({
        kind: "aborted",
        reason: "lease_lost",
        runs: 1,
        lastPublishedRun: null,
      });
      // The master was written before the binding CAS failed.
      expect(await readTextIfExists(masterPlaylistPath(root, sessionId))).not.toBeNull();
    } finally {
      await cleanupTempDir(root);
    }
  });

  test("restarts a failed encoder in a new run directory and fails after the restart limit", async () => {
    const root = await makeTempDir();
    try {
      const { deps } = await baseDeps({ root });
      deps.config = {
        ...deps.config,
        encoderMaxRestarts: 1,
        encoderRestartBackoffMs: 1,
        encoderRestartMaxBackoffMs: 1,
      };
      const observedRuns: number[] = [];
      deps.runFfmpeg = async (options) => {
        observedRuns.push(runNumberFromArgs(options.args));
        throw new EncoderProcessError("ffmpeg_exit", "FFmpeg exited with an error", {
          exitCode: 1,
          diagnostic: "input failed",
        });
      };

      const result = await superviseEncoding(deps);
      expect(result).toEqual({
        kind: "failed",
        failures: 2,
        maxRestarts: 1,
        lastPublishedRun: null,
      });
      expect(observedRuns).toEqual([1, 2]);
      expect((await readdir(sessionDir(root, sessionId))).sort()).toEqual(["1", "2"]);
    } finally {
      await cleanupTempDir(root);
    }
  });

  test("does not start a run when aborted during the disk check", async () => {
    const root = await makeTempDir();
    try {
      const { deps, control, log } = await baseDeps({ root });
      deps.sweeper = {
        ensureDiskSpace: async () => {
          control.abort("shutdown");
          return { ok: true, freeBytes: 1024 };
        },
      };
      let runs = 0;
      deps.runFfmpeg = async () => {
        runs += 1;
      };

      const result = await superviseEncoding(deps);
      expect(result).toEqual({
        kind: "aborted",
        reason: "shutdown",
        runs: 0,
        lastPublishedRun: null,
      });
      expect(runs).toBe(0);
      expect(await pathExists(sessionDir(root, sessionId))).toBe(false);
      expect(
        log.entries.some((entry) => entry.message === "encoder run starting"),
      ).toBe(false);
    } finally {
      await cleanupTempDir(root);
    }
  });

  test("does not start FFmpeg and fails when disk space is insufficient", async () => {
    const root = await makeTempDir();
    try {
      let runs = 0;
      const { deps } = await baseDeps({ root });
      deps.config = { ...deps.config, encoderMaxRestarts: 0 };
      deps.sweeper = {
        ensureDiskSpace: async () => ({ ok: false, freeBytes: 12 }),
      };
      deps.runFfmpeg = async () => {
        runs += 1;
      };

      const result = await superviseEncoding(deps);
      expect(result).toEqual({
        kind: "failed",
        failures: 1,
        maxRestarts: 0,
        lastPublishedRun: null,
      });
      expect(runs).toBe(0);
      expect(await pathExists(sessionDir(root, sessionId))).toBe(false);
    } finally {
      await cleanupTempDir(root);
    }
  });

  test("resets consecutive failures after a healthy run", async () => {
    const root = await makeTempDir();
    try {
      const { deps, control, log } = await baseDeps({ root });
      deps.config = {
        ...deps.config,
        encoderMaxRestarts: 1,
        encoderRestartBackoffMs: 1,
        encoderRestartMaxBackoffMs: 1,
        healthyRunMs: 0,
      };
      let calls = 0;
      deps.runFfmpeg = async (options) => {
        calls += 1;
        if (calls >= 2) {
          control.abort("shutdown");
          throw new AbortError();
        }
        throw new EncoderProcessError("ffmpeg_exit", "FFmpeg exited with an error");
      };

      const result = await superviseEncoding(deps);
      expect(result).toEqual({
        kind: "aborted",
        reason: "shutdown",
        runs: 2,
        lastPublishedRun: null,
      });
      expect(calls).toBe(2);
      expect(
        log.entries.some(
          (entry) =>
            entry.message === "encoder run failed" &&
            entry.meta.healthyRun === true &&
            entry.meta.consecutiveFailures === 1,
        ),
      ).toBe(true);
    } finally {
      await cleanupTempDir(root);
    }
  });

  test("refreshes the output binding TTL periodically during a live run", async () => {
    const root = await makeTempDir();
    let clock = 1_000_000;
    let promise: Promise<Awaited<ReturnType<typeof superviseEncoding>>> | null = null;
    const { deps, control, log } = await baseDeps({ root });
    try {
      deps.now = () => clock;
      deps.config = { ...deps.config, outputTtlSeconds: 60 };
      const evalCalls: unknown[][] = [];
      deps.redis = redisStub(async (...args) => {
        evalCalls.push(args);
        return 1;
      });
      deps.runFfmpeg = async (options) => {
        await writeVariantOutput(runPathFromArgs(options.args), [0, 1, 2]);
        return waitForAbort(options.signal);
      };

      promise = superviseEncoding(deps);
      await waitFor(() =>
        log.entries.some((entry) => entry.message === "master playlist published"),
      );
      expect(evalCalls).toHaveLength(1);

      clock += 20_000;
      await waitFor(() => evalCalls.length >= 2);
      const refresh = evalCalls[1]!;
      expect(refresh[2]).toBe(`worker:lease:${sessionId}`);
      expect(refresh[3]).toBe(`hls:output:${sessionId}`);
      expect(refresh[4]).toBe("worker-a");
      expect(refresh[5]).toBe("1");
      expect(refresh[6]).toBe("5");
      expect(refresh[7]).toBe(`worker/${sessionId}/1`);
      expect(refresh[8]).toBe("60");

      control.abort("session_ended");
      expect(await promise).toEqual({
        kind: "aborted",
        reason: "session_ended",
        runs: 1,
        lastPublishedRun: 1,
      });
    } finally {
      control.abort("shutdown");
      await promise?.catch(() => {});
      await cleanupTempDir(root);
    }
  });

  test("refreshes the previous run binding while a restarted run has not published", async () => {
    const root = await makeTempDir();
    let clock = 1_000_000;
    let promise: Promise<Awaited<ReturnType<typeof superviseEncoding>>> | null = null;
    const { deps, control, log } = await baseDeps({ root });
    try {
      deps.now = () => clock;
      deps.config = {
        ...deps.config,
        outputTtlSeconds: 60,
        encoderRestartBackoffMs: 1,
        encoderRestartMaxBackoffMs: 1,
      };
      const evalCalls: unknown[][] = [];
      deps.redis = redisStub(async (...args) => {
        evalCalls.push(args);
        return 1;
      });
      let calls = 0;
      deps.runFfmpeg = async (options) => {
        calls += 1;
        if (calls === 1) {
          await writeVariantOutput(runPathFromArgs(options.args), [0, 1, 2]);
          await waitFor(() =>
            log.entries.some((entry) => entry.message === "master playlist published"),
          );
          throw new EncoderProcessError("ffmpeg_exit", "FFmpeg exited with an error", {
            exitCode: 1,
          });
        }
        return waitForAbort(options.signal);
      };

      promise = superviseEncoding(deps);
      await waitFor(() =>
        log.entries.some(
          (entry) => entry.message === "encoder run starting" && entry.meta.run === 2,
        ),
      );
      expect(evalCalls).toHaveLength(1);

      clock += 20_000;
      await waitFor(() => evalCalls.length >= 2);
      expect(evalCalls[1]![7]).toBe(`worker/${sessionId}/1`);
      expect(evalCalls[1]![8]).toBe("60");

      control.abort("session_ended");
      expect(await promise).toEqual({
        kind: "aborted",
        reason: "session_ended",
        runs: 2,
        lastPublishedRun: 1,
      });
    } finally {
      control.abort("shutdown");
      await promise?.catch(() => {});
      await cleanupTempDir(root);
    }
  });

  test("aborts with lease_lost when a periodic binding refresh is rejected", async () => {
    const root = await makeTempDir();
    let clock = 1_000_000;
    let promise: Promise<Awaited<ReturnType<typeof superviseEncoding>>> | null = null;
    const { deps, control, log } = await baseDeps({ root });
    try {
      deps.now = () => clock;
      deps.config = { ...deps.config, outputTtlSeconds: 60 };
      let evalCalls = 0;
      deps.redis = redisStub(async () => {
        evalCalls += 1;
        return evalCalls === 1 ? 1 : 0;
      });
      deps.runFfmpeg = async (options) => {
        await writeVariantOutput(runPathFromArgs(options.args), [0, 1, 2]);
        return waitForAbort(options.signal);
      };

      promise = superviseEncoding(deps);
      await waitFor(() =>
        log.entries.some((entry) => entry.message === "master playlist published"),
      );
      clock += 20_000;
      await waitFor(() => control.signal.aborted);
      expect(control.reason).toBe("lease_lost");
      expect(evalCalls).toBe(2);
      expect(await promise).toEqual({
        kind: "aborted",
        reason: "lease_lost",
        runs: 1,
        lastPublishedRun: 1,
      });
    } finally {
      control.abort("shutdown");
      await promise?.catch(() => {});
      await cleanupTempDir(root);
    }
  });

  test("retries a skipped binding refresh after a transient lease renewal failure", async () => {
    const root = await makeTempDir();
    let clock = 1_000_000;
    let promise: Promise<Awaited<ReturnType<typeof superviseEncoding>>> | null = null;
    const { deps, control, log } = await baseDeps({ root });
    try {
      deps.now = () => clock;
      deps.config = { ...deps.config, outputTtlSeconds: 60 };
      let allowFresh = true;
      const keeper = makeKeeper({ fresh: async () => allowFresh });
      deps.leaseKeeper = keeper;
      let evalCalls = 0;
      deps.redis = redisStub(async () => {
        evalCalls += 1;
        return 1;
      });
      deps.runFfmpeg = async (options) => {
        await writeVariantOutput(runPathFromArgs(options.args), [0, 1, 2]);
        return waitForAbort(options.signal);
      };

      promise = superviseEncoding(deps);
      await waitFor(() =>
        log.entries.some((entry) => entry.message === "master playlist published"),
      );
      expect(keeper.freshCalls).toBe(1);
      expect(evalCalls).toBe(1);

      allowFresh = false;
      clock += 20_000;
      await waitFor(() => keeper.freshCalls >= 2);
      expect(evalCalls).toBe(1);

      allowFresh = true;
      clock += 1_000;
      await waitFor(() => evalCalls >= 2);
      expect(keeper.freshCalls).toBe(3);

      control.abort("session_ended");
      expect(await promise).toEqual({
        kind: "aborted",
        reason: "session_ended",
        runs: 1,
        lastPublishedRun: 1,
      });
    } finally {
      control.abort("shutdown");
      await promise?.catch(() => {});
      await cleanupTempDir(root);
    }
  });

  test("logs and retries a transient output binding refresh failure with bounded backoff", async () => {
    const root = await makeTempDir();
    let clock = 1_000_000;
    let promise: Promise<Awaited<ReturnType<typeof superviseEncoding>>> | null = null;
    const { deps, control, log } = await baseDeps({ root });
    try {
      deps.now = () => clock;
      deps.config = { ...deps.config, outputTtlSeconds: 60 };
      let evalCalls = 0;
      deps.redis = redisStub(async () => {
        evalCalls += 1;
        if (evalCalls === 2 || evalCalls === 3) {
          throw new Error("redis temporarily unavailable");
        }
        return 1;
      });
      deps.runFfmpeg = async (options) => {
        await writeVariantOutput(runPathFromArgs(options.args), [0, 1, 2]);
        return waitForAbort(options.signal);
      };

      promise = superviseEncoding(deps);
      await waitFor(() =>
        log.entries.some((entry) => entry.message === "master playlist published"),
      );
      expect(evalCalls).toBe(1);

      clock += 20_000;
      await waitFor(() => evalCalls >= 2);
      await waitFor(() =>
        log.entries.some(
          (entry) => entry.message === "output binding refresh failed; will retry",
        ),
      );
      const warning = log.entries.find(
        (entry) => entry.message === "output binding refresh failed; will retry",
      )!;
      expect(warning.meta.run).toBe(1);
      expect(warning.meta.errorName).toBe("Error");
      expect(JSON.stringify(warning.meta)).not.toContain(
        "redis temporarily unavailable",
      );
      expect(control.signal.aborted).toBe(false);

      // First retry backs off 1s instead of waiting another full 20s interval.
      clock += 1_000;
      await waitFor(() => evalCalls >= 3);
      // Second consecutive failure doubles the retry delay to 2s.
      clock += 1_999;
      await settle();
      expect(evalCalls).toBe(3);
      clock += 1;
      await waitFor(() => evalCalls >= 4);
      // A successful refresh restores the normal TTL/3 interval.
      clock += 19_999;
      await settle();
      expect(evalCalls).toBe(4);
      clock += 1;
      await waitFor(() => evalCalls >= 5);

      control.abort("session_ended");
      expect(await promise).toEqual({
        kind: "aborted",
        reason: "session_ended",
        runs: 1,
        lastPublishedRun: 1,
      });
    } finally {
      control.abort("shutdown");
      await promise?.catch(() => {});
      await cleanupTempDir(root);
    }
  });

  test("fails without starting a run when the worker run limit is reached", async () => {
    const root = await makeTempDir();
    try {
      await ensureSessionRunDirs({
        hlsRoot: root,
        sessionId,
        run: 999_999,
        variantCount: 1,
      });
      let sweeperCalls = 0;
      let runnerCalls = 0;
      const { deps } = await baseDeps({ root });
      deps.sweeper = {
        ensureDiskSpace: async () => {
          sweeperCalls += 1;
          return { ok: true, freeBytes: 1024 };
        },
      };
      deps.runFfmpeg = async () => {
        runnerCalls += 1;
      };

      const result = await superviseEncoding(deps);
      expect(result).toEqual({
        kind: "failed",
        failures: 0,
        maxRestarts: deps.config.encoderMaxRestarts,
        lastPublishedRun: null,
      });
      expect(sweeperCalls).toBe(0);
      expect(runnerCalls).toBe(0);
    } finally {
      await cleanupTempDir(root);
    }
  });
});
