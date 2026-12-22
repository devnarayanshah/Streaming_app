import { describe, expect, test } from "bun:test";
import { buildApp } from "../src/app";
import { loadConfig } from "../src/config/env";
import type { Db } from "../src/db/client";
import type { MediaStore } from "../src/media/store";

const hookSecret = "hook-secret-".padEnd(32, "x");

const config = loadConfig({
  DATABASE_URL: "postgresql://user:pass@localhost:5432/app",
  REDIS_URL: "redis://localhost:6379",
  MEDIA_HOOK_SECRET: hookSecret,
  CORS_ORIGINS: "https://app.example",
});

const mediaStore: MediaStore = {
  async setSessionMediaPath() {},
  async getSessionMediaPath() {
    return null;
  },
  async deleteSessionMediaPath() {},
};

function appWithDb(execute: (query: unknown) => Promise<unknown> = async () => []) {
  return buildApp({
    db: { execute } as unknown as Db,
    config,
    mediaStore,
  });
}

describe("app", () => {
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

  test("returns a structured 404", async () => {
    const app = appWithDb();
    const response = await app.handle(new Request("http://localhost/nope"));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: { code: "not_found", message: "Route not found" },
    });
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
});
