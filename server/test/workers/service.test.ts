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
  type WorkerSessionDegradeInput,
} from "../../src/workers/service";

const sessionId = "11111111-1111-4111-8111-111111111111";

class FakeLeaseStore implements WorkerLeaseStore {
  acquireCalls: LeaseAcquireInput[] = [];
  renewCalls: Array<LeaseTokenInput & { ttlMs: number }> = [];
  releaseCalls: LeaseTokenInput[] = [];
  verifyCalls: LeaseTokenInput[] = [];
  acquireResult: LeaseAcquireResult = { ok: true, fence: 3, reused: false };
  renewResult: LeaseMutationResult = { ok: true };
  releaseResult: LeaseMutationResult = { ok: true };
  verifyResult: LeaseMutationResult = { ok: true };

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
  async verify(input: LeaseTokenInput) {
    this.verifyCalls.push(input);
    return this.verifyResult;
  }
}

function setup(
  session: WorkerSession | null = { id: sessionId, status: "live", attempt: 1 },
) {
  const leaseStore = new FakeLeaseStore();
  const degradedCalls: WorkerSessionDegradeInput[] = [];
  let degradedResult = true;
  const deps: WorkerLeaseDeps = {
    findSession: async () => session,
    leaseStore,
    leaseTtlMs: 15_000,
    async markSessionDegraded(input) {
      degradedCalls.push(input);
      return degradedResult;
    },
  };
  return {
    service: createWorkerLeaseService(deps),
    leaseStore,
    degradedCalls,
    setDegradedResult(value: boolean) {
      degradedResult = value;
    },
  };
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

  test("re-checks the session after acquiring and releases on a finalization race", async () => {
    const leaseStore = new FakeLeaseStore();
    leaseStore.acquireResult = { ok: true, fence: 7, reused: false };
    const sessions: Array<WorkerSession | null> = [
      { id: sessionId, status: "live", attempt: 1 },
      { id: sessionId, status: "offline", attempt: 1 },
    ];
    const service = createWorkerLeaseService({
      findSession: async () => sessions.shift() ?? null,
      leaseStore,
      leaseTtlMs: 15_000,
      markSessionDegraded: async () => true,
    });

    expect(
      await service.acquire({ sessionId, attempt: 1, workerId: "worker-a" }),
    ).toMatchObject({ ok: false, status: 409, code: "session_not_active" });
    expect(leaseStore.acquireCalls).toHaveLength(1);
    expect(leaseStore.releaseCalls).toEqual([
      { sessionId, attempt: 1, workerId: "worker-a", fence: 7 },
    ]);
  });

  test("releases the acquired lease when the re-check changes attempt or fails", async () => {
    const leaseStore = new FakeLeaseStore();
    leaseStore.acquireResult = { ok: true, fence: 8, reused: false };
    const sessions: Array<WorkerSession | null> = [
      { id: sessionId, status: "live", attempt: 1 },
      { id: sessionId, status: "live", attempt: 2 },
    ];
    const rechecked = createWorkerLeaseService({
      findSession: async () => sessions.shift() ?? null,
      leaseStore,
      leaseTtlMs: 15_000,
      markSessionDegraded: async () => true,
    });

    expect(
      await rechecked.acquire({ sessionId, attempt: 1, workerId: "worker-a" }),
    ).toMatchObject({ ok: false, status: 409, code: "attempt_mismatch" });
    expect(leaseStore.releaseCalls).toEqual([
      { sessionId, attempt: 1, workerId: "worker-a", fence: 8 },
    ]);

    let calls = 0;
    const failing = createWorkerLeaseService({
      findSession: async () => {
        calls += 1;
        if (calls === 1) return { id: sessionId, status: "live", attempt: 1 };
        throw new Error("database unavailable");
      },
      leaseStore,
      leaseTtlMs: 15_000,
      markSessionDegraded: async () => true,
    });

    await expect(
      failing.acquire({ sessionId, attempt: 1, workerId: "worker-a" }),
    ).rejects.toThrow("database unavailable");
    expect(leaseStore.releaseCalls).toHaveLength(2);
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
        markSessionDegraded: async () => true,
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
      markSessionDegraded: async () => true,
    });
    expect(await service.renew(token)).toMatchObject({
      ok: false,
      status: 409,
      code: "attempt_mismatch",
    });
    expect(leaseStore.renewCalls).toHaveLength(0);
  });
});

describe("worker status degradation", () => {
  const body = {
    sessionId,
    attempt: 1,
    workerId: "worker-a",
    fence: 5,
    status: "degraded" as const,
    reason: "transcoder_failed" as const,
  };
  const token = { sessionId, attempt: 1, workerId: "worker-a", fence: 5 };

  test("rejects missing, inactive, and attempt-mismatched sessions before touching Redis", async () => {
    const missing = setup(null);
    expect(await missing.service.reportDegraded(body)).toEqual({
      ok: false,
      status: 404,
      code: "session_not_found",
      message: "Session not found",
    });
    expect(missing.leaseStore.verifyCalls).toHaveLength(0);

    for (const status of ["ingesting", "transcoding", "ending", "offline", "errored"] as const) {
      const inactive = setup({ id: sessionId, status, attempt: 1 });
      expect(await inactive.service.reportDegraded(body)).toMatchObject({
        ok: false,
        status: 409,
        code: "session_not_active",
      });
      expect(inactive.leaseStore.verifyCalls).toHaveLength(0);
    }

    const mismatch = setup({ id: sessionId, status: "live", attempt: 2 });
    expect(await mismatch.service.reportDegraded(body)).toMatchObject({
      ok: false,
      status: 409,
      code: "attempt_mismatch",
    });
    expect(mismatch.leaseStore.verifyCalls).toHaveLength(0);
  });

  test("rejects stale fencing tokens without updating session state", async () => {
    const { service, leaseStore, degradedCalls } = setup();
    leaseStore.verifyResult = { ok: false, reason: "lease_lost" };

    expect(await service.reportDegraded(body)).toEqual({
      ok: false,
      status: 409,
      code: "lease_lost",
      message: "Worker lease is no longer held",
    });
    expect(leaseStore.verifyCalls).toEqual([token]);
    expect(leaseStore.renewCalls).toHaveLength(0);
    expect(degradedCalls).toHaveLength(0);
  });

  test("marks live and already-degraded sessions degraded for the current lease owner", async () => {
    for (const status of ["live", "degraded"] as const) {
      const { service, leaseStore, degradedCalls } = setup({
        id: sessionId,
        status,
        attempt: 1,
      });

      expect(await service.reportDegraded(body)).toEqual({ ok: true });
      expect(leaseStore.verifyCalls).toEqual([token]);
      expect(leaseStore.renewCalls).toHaveLength(0);
      expect(degradedCalls).toEqual([
        { sessionId, attempt: 1, reason: "transcoder_failed" },
      ]);
    }
  });

  test("is idempotent when the conditional database update loses a lifecycle race", async () => {
    const { service, leaseStore, degradedCalls, setDegradedResult } = setup();
    setDegradedResult(false);

    expect(await service.reportDegraded(body)).toEqual({ ok: true });
    expect(leaseStore.verifyCalls).toEqual([token]);
    expect(degradedCalls).toHaveLength(1);
  });
});
