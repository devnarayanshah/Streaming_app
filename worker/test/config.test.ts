import { describe, expect, test } from "bun:test";
import { defaultWorkerId, loadWorkerConfig } from "../src/config";

const secret = "0123456789abcdef0123456789abcdef";

describe("loadWorkerConfig", () => {
  test("loads defaults from the required environment", () => {
    const config = loadWorkerConfig({
      REDIS_URL: "redis://127.0.0.1:6379",
      WORKER_HOOK_SECRET: secret,
    });

    expect(config.redisUrl).toBe("redis://127.0.0.1:6379");
    expect(config.workerApiUrl).toBe("http://localhost:8000");
    expect(config.workerHookSecret).toBe(secret);
    expect(config.workerId).toMatch(/^worker-/);
    expect(config.hlsRoot).toBe("/hls");
    expect(config.mediaRtspBaseUrl).toBe("rtsp://localhost:8554");
    expect(config.ffmpegPath).toBe("ffmpeg");
    expect(config.ffprobePath).toBe("ffprobe");
    expect(config.workerLeaseTtlMs).toBe(15_000);
    expect(config.hlsSegmentDurationSeconds).toBe(2);
    expect(config.hlsPlaylistSize).toBe(30);
    expect(config.hlsRetentionSegments).toBe(10);
    expect(config.encoderMaxRestarts).toBe(5);
    expect(config.encoderRestartBackoffMs).toBe(1000);
    expect(config.encoderRestartMaxBackoffMs).toBe(15_000);
    expect(config.healthyRunMs).toBe(60_000);
    expect(config.minFreeDiskBytes).toBe(1024 * 1024 * 1024);
    expect(config.outputTtlSeconds).toBe(7 * 24 * 60 * 60);
  });

  test("coerces numeric strings and trims trailing URL slashes", () => {
    const config = loadWorkerConfig({
      REDIS_URL: "rediss://redis.internal:6380/1",
      WORKER_HOOK_SECRET: secret,
      WORKER_ID: "worker-a:1",
      WORKER_API_URL: "https://api.example.com/",
      MEDIA_RTSP_BASE_URL: "rtsp://mediamtx:8554/",
      HLS_ROOT: "/data/hls",
      WORKER_LEASE_TTL_MS: "21000",
      HLS_SEGMENT_DURATION_SECONDS: "4",
      HLS_PLAYLIST_SIZE: "45",
      ENCODER_MAX_RESTARTS: "0",
      ENCODER_RESTART_BACKOFF_MS: "250",
      ENCODER_RESTART_MAX_BACKOFF_MS: "5000",
      HEALTHY_RUN_MS: "120000",
    });

    expect(config.workerId).toBe("worker-a:1");
    expect(config.workerApiUrl).toBe("https://api.example.com");
    expect(config.mediaRtspBaseUrl).toBe("rtsp://mediamtx:8554");
    expect(config.hlsRoot).toBe("/data/hls");
    expect(config.workerLeaseTtlMs).toBe(21_000);
    expect(config.hlsSegmentDurationSeconds).toBe(4);
    expect(config.hlsPlaylistSize).toBe(45);
    expect(config.encoderMaxRestarts).toBe(0);
    expect(config.encoderRestartBackoffMs).toBe(250);
    expect(config.encoderRestartMaxBackoffMs).toBe(5000);
    expect(config.healthyRunMs).toBe(120_000);
  });

  test("sanitizes and clamps the default worker id to the API limit", () => {
    expect(defaultWorkerId("host", 42)).toBe("worker-host-42");
    const weird = defaultWorkerId(`bad host/${"x".repeat(300)}`, 12345);
    expect(weird.length).toBeLessThanOrEqual(128);
    expect(weird).toMatch(/^[A-Za-z0-9._:-]+$/);
    expect(weird.endsWith("-12345")).toBe(true);
  });

  test("treats empty optional strings as unset", () => {
    const config = loadWorkerConfig({
      REDIS_URL: "redis://127.0.0.1:6379",
      WORKER_HOOK_SECRET: secret,
      WORKER_API_URL: "",
      WORKER_ID: "",
      MEDIA_RTSP_BASE_URL: "",
      WORKER_LEASE_TTL_MS: "",
    });

    expect(config.workerApiUrl).toBe("http://localhost:8000");
    expect(config.workerId).toMatch(/^worker-/);
    expect(config.mediaRtspBaseUrl).toBe("rtsp://localhost:8554");
    expect(config.workerLeaseTtlMs).toBe(15_000);
  });

  test("rejects missing or invalid required config", () => {
    expect(() => loadWorkerConfig({ WORKER_HOOK_SECRET: secret })).toThrow(
      /REDIS_URL/,
    );
    expect(() =>
      loadWorkerConfig({ REDIS_URL: "http://localhost:6379", WORKER_HOOK_SECRET: secret }),
    ).toThrow(/redis/);
    expect(() =>
      loadWorkerConfig({ REDIS_URL: "redis://localhost:6379", WORKER_HOOK_SECRET: "short" }),
    ).toThrow(/WORKER_HOOK_SECRET/);
    expect(() =>
      loadWorkerConfig({
        REDIS_URL: "redis://localhost:6379",
        WORKER_HOOK_SECRET: secret,
        WORKER_ID: "bad worker id",
      }),
    ).toThrow(/WORKER_ID|worker id|Invalid worker id/i);
    expect(() =>
      loadWorkerConfig({
        REDIS_URL: "redis://localhost:6379",
        WORKER_HOOK_SECRET: secret,
        WORKER_LEASE_TTL_MS: "100",
      }),
    ).toThrow(/WORKER_LEASE_TTL_MS/);
    expect(() =>
      loadWorkerConfig({
        REDIS_URL: "redis://localhost:6379",
        WORKER_HOOK_SECRET: secret,
        ENCODER_MAX_RESTARTS: "100",
      }),
    ).toThrow(/ENCODER_MAX_RESTARTS/);
  });
});
