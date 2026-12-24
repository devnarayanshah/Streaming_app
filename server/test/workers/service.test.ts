import { describe, expect, test } from "bun:test";
import type {
  LeaseAcquireInput,
  LeaseAcquireResult,
  LeaseMutationResult,
  LeaseTokenInput,
  WorkerLeaseStore,
} from "../../src/workers/lease";
import {
  createWorkerLeaseService,
  type WorkerLeaseDeps,
  type WorkerSession,
} from "../../src/workers/service";

const sessionId = "11111111-1111-4111-8111-111111111111";

class FakeLeaseStore implements WorkerLeaseStore {
  acquireCalls: LeaseAcquireInput[] = [];
  renewCalls: Array<LeaseTokenInput & { ttlMs: number }> = [];
  releaseCalls: LeaseTokenInput[] = [];
  acquireResult: LeaseAcquireResult = { ok: true, fence: 3, reused: false };
  renewResult: LeaseMutationResult = { ok: true };
  releaseResult: LeaseMutationResult = { ok: true };

  async acquire(input: LeaseAcquireInput) {
    this.acquireCalls.push(input);
    return this.acquireResult;
  }
  async renew(input: LeaseTokenInput & { ttlMs: number }) {
    this.renewCalls.push(input);
    return this.renewResult;
  }
  async release(input: LeaseTokenInput) {
    this.releaseCalls.push(input);
    return this.releaseResult;
  }
}

function setup(
  session: WorkerSession | null = { id: sessionId, status: "live", attempt: 1 },
) {
  const leaseStore = new FakeLeaseStore();
  const deps: WorkerLeaseDeps = {
    findSession: async () => session,
    leaseStore,
    leaseTtlMs: 15_000,
  };
  return { service: createWorkerLeaseService(deps), leaseStore };
}

describe("worker lease service acquire", () => {
  test("rejects missing, inactive, and attempt-mismatched sessions before touching Redis", async () => {
    const missing = setup(null);
    expect(
      await missing.service.acquire({ sessionId, attempt: 1, workerId: "worker-a" }),
    ).toEqual({
      ok: false,
      status: 404,
      code: "session_not_found",
      message: "Session not found",
    });
    expect(missing.leaseStore.acquireCalls).toHaveLength(0);

    for (const status of ["offline", "errored"] as const) {
      const inactive = setup({ id: sessionId, status, attempt: 1 });
      expect(
        await inactive.service.acquire({ sessionId, attempt: 1, workerId: "worker-a" }),
      ).toMatchObject({ ok: false, status: 409, code: "session_not_active" });
      expect(inactive.leaseStore.acquireCalls).toHaveLength(0);
    }

    const mismatch = setup({ id: sessionId, status: "live", attempt: 2 });
    expect(
      await mismatch.service.acquire({ sessionId, attempt: 1, workerId: "worker-a" }),
    ).toMatchObject({ ok: false, status: 409, code: "attempt_mismatch" });
    expect(mismatch.leaseStore.acquireCalls).toHaveLength(0);
  });

  test("returns lease_conflict when another worker owns the lease", async () => {
    const { service, leaseStore } = setup();
    leaseStore.acquireResult = { ok: false, reason: "conflict" };

    expect(
      await service.acquire({ sessionId, attempt: 1, workerId: "worker-a" }),
    ).toMatchObject({ ok: false, status: 409, code: "lease_conflict" });
    expect(leaseStore.acquireCalls).toEqual([
      { sessionId, attempt: 1, workerId: "worker-a", ttlMs: 15_000 },
    ]);
  });

  test("acquires for active sessions and returns fence and TTL", async () => {
    for (const status of ["ingesting", "transcoding", "live", "degraded", "ending"] as const) {
      const { service, leaseStore } = setup({ id: sessionId, status, attempt: 2 });
      leaseStore.acquireResult = { ok: true, fence: 5, reused: false };

      expect(await service.acquire({ sessionId, attempt: 2, workerId: "worker-a" })).toEqual({
        ok: true,
        lease: {
          sessionId,
          attempt: 2,
          workerId: "worker-a",
          fence: 5,
          ttlMs: 15_000,
        },
      });
    }
  });
});

describe("worker lease service renew and release", () => {
  const token = { sessionId, attempt: 1, workerId: "worker-a", fence: 5 };

  test("renews and releases with the fencing token", async () => {
    const { service, leaseStore } = setup();

    expect(await service.renew(token)).toEqual({
      ok: true,
      lease: { ...token, ttlMs: 15_000 },
    });
    expect(leaseStore.renewCalls).toEqual([{ ...token, ttlMs: 15_000 }]);

    expect(await service.release(token)).toEqual({ ok: true });
    expect(leaseStore.releaseCalls).toEqual([token]);
  });

  test("maps stale fencing tokens to lease_lost", async () => {
    const { service, leaseStore } = setup();
    leaseStore.renewResult = { ok: false, reason: "lease_lost" };
    leaseStore.releaseResult = { ok: false, reason: "lease_lost" };

    expect(await service.renew(token)).toEqual({
      ok: false,
      status: 409,
      code: "lease_lost",
      message: "Worker lease is no longer held",
    });
    expect(await service.release(token)).toEqual({
      ok: false,
      status: 409,
      code: "lease_lost",
      message: "Worker lease is no longer held",
    });
  });

  test("heartbeats signal finalized sessions and mismatched attempts without renewing", async () => {
    for (const status of ["offline", "errored"] as const) {
      const leaseStore = new FakeLeaseStore();
      const service = createWorkerLeaseService({
        findSession: async () => ({ id: sessionId, status, attempt: 1 }),
        leaseStore,
        leaseTtlMs: 15_000,
      });
      expect(await service.renew(token)).toMatchObject({
        ok: false,
        status: 409,
        code: "session_not_active",
      });
      expect(leaseStore.renewCalls).toHaveLength(0);
    }

    const leaseStore = new FakeLeaseStore();
    const service = createWorkerLeaseService({
      findSession: async () => ({ id: sessionId, status: "live", attempt: 2 }),
      leaseStore,
      leaseTtlMs: 15_000,
    });
    expect(await service.renew(token)).toMatchObject({
      ok: false,
      status: 409,
      code: "attempt_mismatch",
    });
    expect(leaseStore.renewCalls).toHaveLength(0);
  });
});
