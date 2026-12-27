import { describe, expect, test } from "bun:test";
import { loadConfig } from "../../src/config/env";

const base = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/app",
  REDIS_URL: "redis://localhost:6379",
  MEDIA_HOOK_SECRET: "a".repeat(32),
  MEDIA_EVENT_SECRET: "e".repeat(32),
  WORKER_HOOK_SECRET: "w".repeat(32),
  PLAYBACK_TOKEN_SECRET: "p".repeat(32),
};

describe("loadConfig", () => {
  test("applies local defaults", () => {
    const config = loadConfig(base);
    expect(config.env).toBe("development");
    expect(config.port).toBe(8000);
    expect(config.host).toBe("0.0.0.0");
    expect(config.publicIngest.rtmp).toBe("rtmp://localhost:1935");
    expect(config.publicIngest.srt).toBe("srt://localhost:8890");
    expect(config.publicHlsBaseUrl).toBe("http://localhost:8080/hls");
    expect(config.playbackTokenSecret).toBe("p".repeat(32));
    expect(config.playbackTokenTtlMs).toBe(120_000);
    expect(config.corsOrigins).toEqual(["http://localhost:3000"]);
    expect(config.mediaEventSecret).toBe("e".repeat(32));
    expect(config.mediaEventReplayWindowMs).toBe(60_000);
    expect(config.mediaApiUrl).toBe("http://localhost:9997");
    expect(config.mediaNodeId).toBe("media-1");
    expect(config.reconcilerIntervalMs).toBe(2000);
    expect(config.reconnectGraceMs).toBe(15_000);
    expect(config.ingestIdleTimeoutMs).toBe(30_000);
    expect(config.runReconciler).toBe(true);
    expect(config.outboxIntervalMs).toBe(1000);
    expect(config.runOutboxDispatcher).toBe(true);
    expect(config.workerLeaseTtlMs).toBe(15_000);
    expect(config.workerLeaseGraceMs).toBe(30_000);
    expect(config.workerHookSecret).toBe("w".repeat(32));
    expect(config.runRetentionCleanup).toBe(true);
    expect(config.retentionCleanupIntervalMs).toBe(3_600_000);
    expect(config.webhookEventRetentionMs).toBe(2_592_000_000);
    expect(config.outboxRetentionMs).toBe(604_800_000);
  });

  test("requires postgres, redis, and strong hook secrets", () => {
    expect(() => loadConfig({})).toThrow("DATABASE_URL");
    expect(() => loadConfig({ ...base, DATABASE_URL: "http://example.com" })).toThrow("postgres://");
    expect(() => loadConfig({ ...base, REDIS_URL: undefined })).toThrow("REDIS_URL");
    expect(() => loadConfig({ ...base, REDIS_URL: "http://example.com" })).toThrow("redis://");
    expect(() => loadConfig({ ...base, MEDIA_HOOK_SECRET: "short" })).toThrow("MEDIA_HOOK_SECRET");
    expect(() => loadConfig({ ...base, MEDIA_EVENT_SECRET: undefined })).toThrow(
      "MEDIA_EVENT_SECRET",
    );
    expect(() => loadConfig({ ...base, MEDIA_EVENT_SECRET: "short" })).toThrow(
      "MEDIA_EVENT_SECRET",
    );
    expect(() => loadConfig({ ...base, WORKER_HOOK_SECRET: undefined })).toThrow(
      "WORKER_HOOK_SECRET",
    );
    expect(() => loadConfig({ ...base, WORKER_HOOK_SECRET: "short" })).toThrow(
      "WORKER_HOOK_SECRET",
    );
    expect(() => loadConfig({ ...base, PLAYBACK_TOKEN_SECRET: undefined })).toThrow(
      "PLAYBACK_TOKEN_SECRET",
    );
    expect(() => loadConfig({ ...base, PLAYBACK_TOKEN_SECRET: "short" })).toThrow(
      "PLAYBACK_TOKEN_SECRET",
    );
  });

  test("validates port, URLs, origins, and worker/outbox timings", () => {
    expect(() => loadConfig({ ...base, PORT: "70000" })).toThrow("PORT");
    expect(() => loadConfig({ ...base, PUBLIC_HLS_BASE_URL: "rtmp://wrong" })).toThrow(
      "PUBLIC_HLS_BASE_URL",
    );
    expect(() => loadConfig({ ...base, PUBLIC_INGEST_SRT_URL: "http://wrong" })).toThrow(
      "PUBLIC_INGEST_SRT_URL",
    );
    expect(() => loadConfig({ ...base, CORS_ORIGINS: "ftp://bad" })).toThrow("CORS_ORIGINS");
    for (const origin of [
      "https://app.example/path",
      "https://app.example?query=1",
      "https://app.example#fragment",
      "https://user:pass@app.example",
    ]) {
      expect(() => loadConfig({ ...base, CORS_ORIGINS: origin })).toThrow(
        "CORS_ORIGINS",
      );
    }
    expect(() => loadConfig({ ...base, MEDIA_API_URL: "ftp://bad" })).toThrow("MEDIA_API_URL");
    expect(() => loadConfig({ ...base, MEDIA_EVENT_REPLAY_WINDOW_MS: "500" })).toThrow(
      "MEDIA_EVENT_REPLAY_WINDOW_MS",
    );
    expect(() => loadConfig({ ...base, MEDIA_EVENT_REPLAY_WINDOW_MS: "301000" })).toThrow(
      "MEDIA_EVENT_REPLAY_WINDOW_MS",
    );
    expect(() => loadConfig({ ...base, RECONCILER_INTERVAL_MS: "100" })).toThrow(
      "RECONCILER_INTERVAL_MS",
    );
    expect(() => loadConfig({ ...base, RECONNECT_GRACE_MS: "-1" })).toThrow(
      "RECONNECT_GRACE_MS",
    );
    expect(() => loadConfig({ ...base, RECONNECT_GRACE_MS: "121000" })).toThrow(
      "RECONNECT_GRACE_MS",
    );
    expect(() => loadConfig({ ...base, INGEST_IDLE_TIMEOUT_MS: "999" })).toThrow(
      "INGEST_IDLE_TIMEOUT_MS",
    );
    expect(() => loadConfig({ ...base, INGEST_IDLE_TIMEOUT_MS: "3600001" })).toThrow(
      "INGEST_IDLE_TIMEOUT_MS",
    );
    expect(() => loadConfig({ ...base, RUN_RECONCILER: "maybe" })).toThrow("RUN_RECONCILER");
    expect(() => loadConfig({ ...base, OUTBOX_POLL_INTERVAL_MS: "50" })).toThrow(
      "OUTBOX_POLL_INTERVAL_MS",
    );
    expect(() => loadConfig({ ...base, RUN_OUTBOX_DISPATCHER: "maybe" })).toThrow(
      "RUN_OUTBOX_DISPATCHER",
    );
    expect(() => loadConfig({ ...base, WORKER_LEASE_TTL_MS: "1000" })).toThrow(
      "WORKER_LEASE_TTL_MS",
    );
    expect(() => loadConfig({ ...base, WORKER_LEASE_TTL_MS: "121000" })).toThrow(
      "WORKER_LEASE_TTL_MS",
    );
    expect(() => loadConfig({ ...base, WORKER_LEASE_GRACE_MS: "-1" })).toThrow(
      "WORKER_LEASE_GRACE_MS",
    );
    expect(() => loadConfig({ ...base, WORKER_LEASE_GRACE_MS: "301000" })).toThrow(
      "WORKER_LEASE_GRACE_MS",
    );
    expect(() => loadConfig({ ...base, RUN_RETENTION_CLEANUP: "maybe" })).toThrow(
      "RUN_RETENTION_CLEANUP",
    );
    expect(() => loadConfig({ ...base, RETENTION_CLEANUP_INTERVAL_MS: "999" })).toThrow(
      "RETENTION_CLEANUP_INTERVAL_MS",
    );
    expect(() => loadConfig({ ...base, RETENTION_CLEANUP_INTERVAL_MS: "86400001" })).toThrow(
      "RETENTION_CLEANUP_INTERVAL_MS",
    );
    expect(() => loadConfig({ ...base, WEBHOOK_EVENT_RETENTION_MS: "59999" })).toThrow(
      "WEBHOOK_EVENT_RETENTION_MS",
    );
    expect(() => loadConfig({ ...base, WEBHOOK_EVENT_RETENTION_MS: "31536000001" })).toThrow(
      "WEBHOOK_EVENT_RETENTION_MS",
    );
    expect(() => loadConfig({ ...base, OUTBOX_RETENTION_MS: "59999" })).toThrow(
      "OUTBOX_RETENTION_MS",
    );
    expect(() => loadConfig({ ...base, OUTBOX_RETENTION_MS: "31536000001" })).toThrow(
      "OUTBOX_RETENTION_MS",
    );
    expect(() => loadConfig({ ...base, PLAYBACK_TOKEN_TTL_MS: "9999" })).toThrow(
      "PLAYBACK_TOKEN_TTL_MS",
    );
    expect(() => loadConfig({ ...base, PLAYBACK_TOKEN_TTL_MS: "3600001" })).toThrow(
      "PLAYBACK_TOKEN_TTL_MS",
    );
  });

  test("normalizes URLs and CSV origins", () => {
    const config = loadConfig({
      ...base,
      CORS_ORIGINS: "https://A.Example/, https://b.example/",
      PUBLIC_INGEST_RTMP_URL: "rtmp://ingest.example:1935/",
      PUBLIC_HLS_BASE_URL: "https://cdn.example/hls/",
      MEDIA_API_URL: "http://media:9997/",
      RECONNECT_GRACE_MS: "30000",
      INGEST_IDLE_TIMEOUT_MS: "45000",
      RUN_RECONCILER: "false",
      OUTBOX_POLL_INTERVAL_MS: "2500",
      RUN_OUTBOX_DISPATCHER: "false",
      WORKER_LEASE_TTL_MS: "30000",
      WORKER_LEASE_GRACE_MS: "45000",
      RUN_RETENTION_CLEANUP: "false",
      RETENTION_CLEANUP_INTERVAL_MS: "7200000",
      WEBHOOK_EVENT_RETENTION_MS: "86400000",
      OUTBOX_RETENTION_MS: "3600000",
      PLAYBACK_TOKEN_TTL_MS: "300000",
    });
    expect(config.corsOrigins).toEqual(["https://a.example", "https://b.example"]);
    expect(config.publicIngest.rtmp).toBe("rtmp://ingest.example:1935");
    expect(config.publicHlsBaseUrl).toBe("https://cdn.example/hls");
    expect(config.mediaApiUrl).toBe("http://media:9997");
    expect(config.reconnectGraceMs).toBe(30_000);
    expect(config.ingestIdleTimeoutMs).toBe(45_000);
    expect(config.runReconciler).toBe(false);
    expect(config.outboxIntervalMs).toBe(2500);
    expect(config.runOutboxDispatcher).toBe(false);
    expect(config.workerLeaseTtlMs).toBe(30_000);
    expect(config.workerLeaseGraceMs).toBe(45_000);
    expect(config.runRetentionCleanup).toBe(false);
    expect(config.retentionCleanupIntervalMs).toBe(7_200_000);
    expect(config.webhookEventRetentionMs).toBe(86_400_000);
    expect(config.outboxRetentionMs).toBe(3_600_000);
    expect(config.playbackTokenTtlMs).toBe(300_000);
  });
});
