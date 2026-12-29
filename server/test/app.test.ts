import { describe, expect, test } from "bun:test";
import { buildApp, MAX_REQUEST_BODY_BYTES } from "../src/app";
import { loadConfig } from "../src/config/env";
import type { Db } from "../src/db/client";
import type { MediaStore } from "../src/media/store";
import type { WorkerLeaseStore } from "../src/workers/lease";

const hookSecret = "hook-secret-".padEnd(32, "x");
const eventSecret = "event-secret-".padEnd(32, "x");
const workerSecret = "worker-secret-".padEnd(32, "x");
const playbackSecret = "playback-secret-".padEnd(32, "x");

const config = loadConfig({
  DATABASE_URL: "postgresql://user:pass@localhost:5432/app",
  REDIS_URL: "redis://localhost:6379",
  MEDIA_HOOK_SECRET: hookSecret,
  MEDIA_EVENT_SECRET: eventSecret,
  WORKER_HOOK_SECRET: workerSecret,
  PLAYBACK_TOKEN_SECRET: playbackSecret,
  CORS_ORIGINS: "https://app.example",
});

const mediaStore: MediaStore = {
  async setSessionMediaPath() {},
  async getSessionMediaPath() {
    return null;
  },
  async refreshSessionMediaPath() {
    return false;
  },
  async deleteSessionMediaPath() {},
};

const workerLeaseStore: WorkerLeaseStore = {
  async acquire() {
    return { ok: true, fence: 1, reused: false };
  },
  async renew() {
    return { ok: true };
  },
  async release() {
    return { ok: true };
  },
  async verify() {
    return { ok: true };
  },
};

function appWithDb(execute: (query: unknown) => Promise<unknown> = async () => []) {
  return buildApp({
    db: { execute } as unknown as Db,
    config,
    mediaStore,
    workerLeaseStore,
  });
}

describe("app", () => {
  test("caps production request bodies at the application JSON limit", () => {
    expect(MAX_REQUEST_BODY_BYTES).toBe(16 * 1024);
  });

  test("serves liveness without touching the database", async () => {
    const app = appWithDb(async () => {
      throw new Error("should not be called");
    });
    const response = await app.handle(new Request("http://localhost/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
  });

  test("readiness reflects database availability", async () => {
    const ready = appWithDb(async () => []);
    expect((await ready.handle(new Request("http://localhost/ready"))).status).toBe(200);

    const down = appWithDb(async () => {
      throw new Error("db down");
    });
    expect((await down.handle(new Request("http://localhost/ready"))).status).toBe(503);
  });

  test("returns a structured 404 with security headers", async () => {
    const app = appWithDb();
    const response = await app.handle(new Request("http://localhost/nope"));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: { code: "not_found", message: "Route not found" },
    });
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  test("adds security headers to success, error, and preflight responses", async () => {
    const app = appWithDb();
    const responses = [
      await app.handle(new Request("http://localhost/health")),
      await app.handle(new Request("http://localhost/nope")),
      await app.handle(
        new Request("http://localhost/health", {
          method: "OPTIONS",
          headers: {
            origin: "https://app.example",
            "access-control-request-method": "GET",
          },
        }),
      ),
    ];
    for (const response of responses) {
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    }
  });

  test("rejects malformed and oversized Content-Length before reading the body", async () => {
    const app = appWithDb(async () => {
      throw new Error("should not be called");
    });
    const oversized = await app.handle(
      new Request("http://localhost/api/streams", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(MAX_REQUEST_BODY_BYTES + 1),
        },
        body: "{}",
      }),
    );
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({
      error: { code: "payload_too_large", message: "Request body too large" },
    });
    expect(oversized.headers.get("x-content-type-options")).toBe("nosniff");
    expect(oversized.headers.get("x-frame-options")).toBe("DENY");
    expect(oversized.headers.get("referrer-policy")).toBe("no-referrer");

    const malformed = await app.handle(
      new Request("http://localhost/api/streams", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": "12x",
        },
        body: "{}",
      }),
    );
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({
      error: { code: "invalid_request", message: "Invalid request" },
    });
    expect(malformed.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("applies CORS only to configured origins", async () => {
    const app = appWithDb();
    const allowed = await app.handle(
      new Request("http://localhost/health", {
        headers: { origin: "https://app.example" },
      }),
    );
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://app.example");

    const denied = await app.handle(
      new Request("http://localhost/health", {
        headers: { origin: "https://evil.example" },
      }),
    );
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("handles CORS preflight as a route with headers and security headers", async () => {
    const app = appWithDb();
    const allowed = await app.handle(
      new Request("http://localhost/api/streams", {
        method: "OPTIONS",
        headers: {
          origin: "https://app.example",
          "access-control-request-method": "POST",
        },
      }),
    );
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://app.example");
    expect(allowed.headers.get("access-control-allow-credentials")).toBe("true");
    expect(allowed.headers.get("access-control-allow-methods")).toContain("POST");
    expect(allowed.headers.get("access-control-max-age")).toBe("600");
    expect(allowed.headers.get("x-content-type-options")).toBe("nosniff");

    const denied = await app.handle(
      new Request("http://localhost/api/streams", {
        method: "OPTIONS",
        headers: {
          origin: "https://evil.example",
          "access-control-request-method": "POST",
        },
      }),
    );
    expect(denied.status).toBe(204);
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
    expect(denied.headers.get("access-control-max-age")).toBe("600");
    expect(denied.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("protects the MediaMTX auth hook with the shared secret", async () => {
    const app = appWithDb();
    const payload = JSON.stringify({ action: "read", path: "live/sk_live_test", ip: "172.18.0.5" });

    const denied = await app.handle(
      new Request("http://localhost/internal/mediamtx/auth?secret=wrong", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      }),
    );
    expect(denied.status).toBe(403);

    const allowed = await app.handle(
      new Request(`http://localhost/internal/mediamtx/auth?secret=${hookSecret}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      }),
    );
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({ ok: true });
  });

  test("allows private reads and denies public reads", async () => {
    const app = appWithDb();
    const url = `http://localhost/internal/mediamtx/auth?secret=${hookSecret}`;

    const privateRead = await app.handle(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "read", path: "live/sk_live_test", ip: "172.18.0.5" }),
      }),
    );
    expect(privateRead.status).toBe(200);

    const publicRead = await app.handle(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "read", path: "live/sk_live_test", ip: "203.0.113.10" }),
      }),
    );
    expect(publicRead.status).toBe(403);
  });

  test("rejects the MediaMTX auth hook from public peers even with the secret", async () => {
    const app = appWithDb();
    const url = `http://localhost/internal/mediamtx/auth?secret=${hookSecret}`;
    const payload = JSON.stringify({
      action: "read",
      path: "live/sk_live_test",
      ip: "172.18.0.5",
    });
    const withPeer = (address: string) => {
      (app as unknown as { server: unknown }).server = {
        requestIP: () => ({ address }),
      };
    };

    withPeer("203.0.113.10");
    const denied = await app.handle(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      }),
    );
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({
      error: { code: "forbidden", message: "Forbidden" },
    });

    withPeer("172.18.0.3");
    const allowed = await app.handle(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      }),
    );
    expect(allowed.status).toBe(200);
  });

  test("rejects invalid MediaMTX auth payloads", async () => {
    const app = appWithDb();
    const response = await app.handle(
      new Request(`http://localhost/internal/mediamtx/auth?secret=${hookSecret}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "unknown", path: "live/x" }),
      }),
    );
    expect(response.status).toBe(400);
  });

  test("protects worker lease routes with the x-worker-secret header", async () => {
    const app = appWithDb();
    const body = JSON.stringify({
      sessionId: "11111111-1111-4111-8111-111111111111",
      attempt: 1,
      workerId: "worker-1",
    });

    const denied = await app.handle(
      new Request("http://localhost/internal/workers/lease", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-worker-secret": "wrong",
        },
        body,
      }),
    );
    expect(denied.status).toBe(403);

    const allowed = await app.handle(
      new Request("http://localhost/internal/workers/lease", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-worker-secret": workerSecret,
        },
        body: JSON.stringify({ sessionId: "not-a-uuid" }),
      }),
    );
    expect(allowed.status).toBe(400);
  });
});
