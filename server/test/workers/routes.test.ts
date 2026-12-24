import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { workerRoutes } from "../../src/workers/routes";
import type {
  WorkerLeaseResult,
  WorkerLeaseService,
  WorkerReleaseResult,
} from "../../src/workers/service";

const workerSecret = "w".repeat(32);
const sessionId = "11111111-1111-4111-8111-111111111111";
const token = { sessionId, attempt: 1, workerId: "worker-a", fence: 3 };
const lease = { ...token, ttlMs: 15_000 };

function fakeService(overrides: Partial<WorkerLeaseService> = {}) {
  const calls = {
    acquire: [] as unknown[],
    renew: [] as unknown[],
    release: [] as unknown[],
    reportDegraded: [] as unknown[],
  };
  const service: WorkerLeaseService = {
    async acquire(input) {
      calls.acquire.push(input);
      return { ok: true, lease } as WorkerLeaseResult;
    },
    async renew(input) {
      calls.renew.push(input);
      return { ok: true, lease } as WorkerLeaseResult;
    },
    async release(input) {
      calls.release.push(input);
      return { ok: true } as WorkerReleaseResult;
    },
    async reportDegraded(input) {
      calls.reportDegraded.push(input);
      return { ok: true } as WorkerReleaseResult;
    },
    ...overrides,
  };
  return { service, calls };
}

function appWith(service: WorkerLeaseService) {
  return new Elysia().use(workerRoutes({ config: { workerHookSecret: workerSecret }, service }));
}

function post(path: string, body: unknown, secret: string | null = workerSecret) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (secret !== null) headers["x-worker-secret"] = secret;
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("worker routes", () => {
  test("rejects requests without the valid worker secret", async () => {
    const { service, calls } = fakeService();
    const app = appWith(service);
    const body = { sessionId, attempt: 1, workerId: "worker-a" };

    for (const secret of [null, "wrong"]) {
      for (const [path, bodyForPath] of [
        ["/internal/workers/lease", body],
        [
          "/internal/workers/status",
          {
            ...token,
            status: "degraded",
            reason: "transcoder_failed",
          },
        ],
      ] as const) {
        const response = await app.handle(post(path, bodyForPath, secret));
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({
          error: { code: "forbidden", message: "Forbidden" },
        });
      }
    }
    expect(calls.acquire).toHaveLength(0);
    expect(calls.reportDegraded).toHaveLength(0);
  });

  test("validates request bodies", async () => {
    const { service, calls } = fakeService();
    const app = appWith(service);

    const lease = await app.handle(post("/internal/workers/lease", { sessionId: "nope" }));
    expect(lease.status).toBe(400);

    const heartbeat = await app.handle(
      post("/internal/workers/heartbeat", { sessionId, attempt: 1, workerId: "worker-a" }),
    );
    expect(heartbeat.status).toBe(400);

    const release = await app.handle(
      post("/internal/workers/release", { ...token, extra: true }),
    );
    expect(release.status).toBe(400);

    for (const invalidStatus of [
      { ...token, status: "degraded", reason: "freeform error text" },
      { ...token, status: "offline", reason: "transcoder_failed" },
      { ...token, status: "degraded", reason: "transcoder_failed", extra: true },
    ]) {
      const response = await app.handle(post("/internal/workers/status", invalidStatus));
      expect(response.status).toBe(400);
    }
    expect(calls.acquire).toHaveLength(0);
    expect(calls.renew).toHaveLength(0);
    expect(calls.release).toHaveLength(0);
    expect(calls.reportDegraded).toHaveLength(0);
  });

  test("acquires, renews, and releases a lease", async () => {
    const { service, calls } = fakeService();
    const app = appWith(service);
    const acquireBody = { sessionId, attempt: 1, workerId: "worker-a" };

    const acquired = await app.handle(post("/internal/workers/lease", acquireBody));
    expect(acquired.status).toBe(200);
    expect(await acquired.json()).toEqual({ ok: true, lease });
    expect(calls.acquire).toEqual([acquireBody]);

    const heartbeat = await app.handle(post("/internal/workers/heartbeat", token));
    expect(heartbeat.status).toBe(200);
    expect(await heartbeat.json()).toEqual({ ok: true, lease });
    expect(calls.renew).toEqual([token]);

    const released = await app.handle(post("/internal/workers/release", token));
    expect(released.status).toBe(200);
    expect(await released.json()).toEqual({ ok: true });
    expect(calls.release).toEqual([token]);
  });

  test("accepts a bounded degraded status report with the lease token", async () => {
    const { service, calls } = fakeService();
    const app = appWith(service);
    const statusBody = {
      ...token,
      status: "degraded",
      reason: "preflight_rejected",
    };

    const response = await app.handle(post("/internal/workers/status", statusBody));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(calls.reportDegraded).toEqual([statusBody]);
  });

  test("maps service errors to HTTP errors", async () => {
    const { service } = fakeService({
      async acquire() {
        return {
          ok: false,
          status: 409,
          code: "lease_conflict",
          message: "Session is leased by another worker",
        };
      },
      async renew() {
        return {
          ok: false,
          status: 409,
          code: "lease_lost",
          message: "Worker lease is no longer held",
        };
      },
      async release() {
        return {
          ok: false,
          status: 409,
          code: "lease_lost",
          message: "Worker lease is no longer held",
        };
      },
      async reportDegraded() {
        return {
          ok: false,
          status: 409,
          code: "lease_lost",
          message: "Worker lease is no longer held",
        };
      },
    });
    const app = appWith(service);

    const conflict = await app.handle(
      post("/internal/workers/lease", { sessionId, attempt: 1, workerId: "worker-a" }),
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({
      error: { code: "lease_conflict", message: "Session is leased by another worker" },
    });

    const heartbeat = await app.handle(post("/internal/workers/heartbeat", token));
    expect(heartbeat.status).toBe(409);
    expect(await heartbeat.json()).toEqual({
      error: { code: "lease_lost", message: "Worker lease is no longer held" },
    });

    const release = await app.handle(post("/internal/workers/release", token));
    expect(release.status).toBe(409);
    expect(await release.json()).toEqual({
      error: { code: "lease_lost", message: "Worker lease is no longer held" },
    });

    const statusReport = await app.handle(
      post("/internal/workers/status", {
        ...token,
        status: "degraded",
        reason: "transcoder_failed",
      }),
    );
    expect(statusReport.status).toBe(409);
    expect(await statusReport.json()).toEqual({
      error: { code: "lease_lost", message: "Worker lease is no longer held" },
    });
  });

  test("returns 503 without leaking details when the lease backend fails", async () => {
    const { service } = fakeService({
      async acquire() {
        throw new Error("redis password in error");
      },
      async reportDegraded() {
        throw new Error("postgres password in error");
      },
    });
    const app = appWith(service);
    const originalError = console.error;
    const logged: unknown[] = [];
    console.error = (...args: unknown[]) => logged.push(args);
    try {
      const response = await app.handle(
        post("/internal/workers/lease", { sessionId, attempt: 1, workerId: "worker-a" }),
      );
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: { code: "lease_unavailable", message: "Worker lease unavailable" },
      });
      expect(JSON.stringify(logged)).not.toContain("redis password");

      const statusFailure = await app.handle(
        post("/internal/workers/status", {
          ...token,
          status: "degraded",
          reason: "transcoder_failed",
        }),
      );
      expect(statusFailure.status).toBe(503);
      expect(await statusFailure.json()).toEqual({
        error: { code: "status_unavailable", message: "Worker status unavailable" },
      });
      expect(JSON.stringify(logged)).not.toContain("postgres password");
    } finally {
      console.error = originalError;
    }
  });
});
