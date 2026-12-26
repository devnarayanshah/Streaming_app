import { describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import {
  ACQUIRE_LEASE_SCRIPT,
  INSPECT_LEASE_SCRIPT,
  RELEASE_LEASE_SCRIPT,
  RENEW_LEASE_SCRIPT,
  VERIFY_LEASE_SCRIPT,
  WORKER_LEASE_SEEN_TTL_MS,
  RedisWorkerLeaseStore,
  workerFenceKey,
  workerLeaseKey,
  workerLeaseSeenKey,
} from "../../src/workers/lease";

const sessionId = "11111111-1111-4111-8111-111111111111";
const nowMs = 1_700_000_000_000;

function fakeRedis(responses: unknown[]) {
  const calls: Array<{ script: string; keys: number; args: string[] }> = [];
  const redis = {
    async eval(script: string, keys: number, ...args: string[]) {
      calls.push({ script, keys, args });
      if (responses.length === 0) throw new Error("no fake response");
      return responses.shift();
    },
  } as unknown as Redis;
  return { redis, calls };
}

describe("worker lease keys", () => {
  test("namespaces leases, fencing counters, and lease activity markers by session", () => {
    expect(workerLeaseKey(sessionId)).toBe(`worker:lease:${sessionId}`);
    expect(workerFenceKey(sessionId)).toBe(`worker:fence:${sessionId}`);
    expect(workerLeaseSeenKey(sessionId)).toBe(`worker:lease-seen:${sessionId}`);
  });
});

describe("RedisWorkerLeaseStore", () => {
  test("acquires a lease with a fencing token and maps conflict/idempotent responses", async () => {
    const { redis, calls } = fakeRedis([[1, 4], [2, 4], [0, 0]]);
    const store = new RedisWorkerLeaseStore(redis, () => nowMs);
    const input = { sessionId, attempt: 2, workerId: "worker-a", ttlMs: 15_000 };

    expect(await store.acquire(input)).toEqual({ ok: true, fence: 4, reused: false });
    expect(await store.acquire(input)).toEqual({ ok: true, fence: 4, reused: true });
    expect(await store.acquire(input)).toEqual({ ok: false, reason: "conflict" });

    expect(calls[0]).toEqual({
      script: ACQUIRE_LEASE_SCRIPT,
      keys: 3,
      args: [
        "worker:lease:11111111-1111-4111-8111-111111111111",
        "worker:fence:11111111-1111-4111-8111-111111111111",
        "worker:lease-seen:11111111-1111-4111-8111-111111111111",
        "worker-a",
        "2",
        "15000",
        String(nowMs),
        String(WORKER_LEASE_SEEN_TTL_MS),
      ],
    });
  });

  test("rejects unexpected script responses", async () => {
    const accept = fakeRedis([["weird"]]);
    const store = new RedisWorkerLeaseStore(accept.redis);
    await expect(
      store.acquire({ sessionId, attempt: 1, workerId: "worker-a", ttlMs: 15_000 }),
    ).rejects.toThrow("unexpected worker lease acquire response");

    const renew = fakeRedis([7]);
    const renewStore = new RedisWorkerLeaseStore(renew.redis);
    await expect(
      renewStore.renew({ sessionId, attempt: 1, workerId: "worker-a", fence: 1, ttlMs: 15_000 }),
    ).rejects.toThrow("unexpected worker lease mutation response");

    const verify = fakeRedis([7]);
    const verifyStore = new RedisWorkerLeaseStore(verify.redis);
    await expect(
      verifyStore.verify({ sessionId, attempt: 1, workerId: "worker-a", fence: 1 }),
    ).rejects.toThrow("unexpected worker lease mutation response");
  });

  test("renews with the exact fencing token and reports lease_lost on mismatch", async () => {
    const { redis, calls } = fakeRedis([1, 0]);
    const store = new RedisWorkerLeaseStore(redis, () => nowMs);
    const input = { sessionId, attempt: 2, workerId: "worker-a", fence: 4, ttlMs: 15_000 };

    expect(await store.renew(input)).toEqual({ ok: true });
    expect(await store.renew(input)).toEqual({ ok: false, reason: "lease_lost" });
    expect(calls[0]).toEqual({
      script: RENEW_LEASE_SCRIPT,
      keys: 2,
      args: [
        "worker:lease:11111111-1111-4111-8111-111111111111",
        "worker:lease-seen:11111111-1111-4111-8111-111111111111",
        "worker-a",
        "2",
        "4",
        "15000",
        String(nowMs),
        String(WORKER_LEASE_SEEN_TTL_MS),
      ],
    });
  });

  test("releases only with the exact fencing token and reports lease_lost on mismatch", async () => {
    const { redis, calls } = fakeRedis([1, 0]);
    const store = new RedisWorkerLeaseStore(redis, () => nowMs);
    const input = { sessionId, attempt: 2, workerId: "worker-a", fence: 4 };

    expect(await store.release(input)).toEqual({ ok: true });
    expect(await store.release(input)).toEqual({ ok: false, reason: "lease_lost" });
    expect(calls[0]).toEqual({
      script: RELEASE_LEASE_SCRIPT,
      keys: 2,
      args: [
        "worker:lease:11111111-1111-4111-8111-111111111111",
        "worker:lease-seen:11111111-1111-4111-8111-111111111111",
        "worker-a",
        "2",
        "4",
        String(nowMs),
        String(WORKER_LEASE_SEEN_TTL_MS),
      ],
    });
  });

  test("verifies the exact fencing token without extending the TTL", async () => {
    const { redis, calls } = fakeRedis([1, 0]);
    const store = new RedisWorkerLeaseStore(redis);
    const input = { sessionId, attempt: 2, workerId: "worker-a", fence: 4 };

    expect(await store.verify(input)).toEqual({ ok: true });
    expect(await store.verify(input)).toEqual({ ok: false, reason: "lease_lost" });
    expect(calls[0]).toEqual({
      script: VERIFY_LEASE_SCRIPT,
      keys: 1,
      args: [
        "worker:lease:11111111-1111-4111-8111-111111111111",
        "worker-a",
        "2",
        "4",
      ],
    });
    expect(calls[0]?.script).not.toContain("PEXPIRE");
  });

  test("inspects active leases and last-seen activity without mutating state", async () => {
    const { redis, calls } = fakeRedis([
      [1, "worker-a", "2", "5", 12_000, nowMs],
      [0, "", "", "", -1, nowMs],
      [0, "", "", "", -1, 0],
    ]);
    const store = new RedisWorkerLeaseStore(redis);

    expect(await store.inspect(sessionId)).toEqual({
      state: "active",
      owner: "worker-a",
      attempt: 2,
      fence: 5,
      remainingTtlMs: 12_000,
      lastSeenAt: new Date(nowMs),
    });
    expect(await store.inspect(sessionId)).toEqual({
      state: "absent",
      lastSeenAt: new Date(nowMs),
    });
    expect(await store.inspect(sessionId)).toEqual({
      state: "absent",
      lastSeenAt: null,
    });

    expect(calls[0]).toEqual({
      script: INSPECT_LEASE_SCRIPT,
      keys: 2,
      args: [
        "worker:lease:11111111-1111-4111-8111-111111111111",
        "worker:lease-seen:11111111-1111-4111-8111-111111111111",
      ],
    });
    expect(calls[0]?.script).not.toContain("PEXPIRE");
    expect(calls[0]?.script).not.toContain("SET");
  });

  test("deletes a finalized session's lease without touching the seen marker", async () => {
    const deleted: string[] = [];
    const redis = {
      async del(key: string) {
        deleted.push(key);
        return 1;
      },
    } as unknown as Redis;
    const store = new RedisWorkerLeaseStore(redis);

    await store.deleteLease(sessionId);
    expect(deleted).toEqual([workerLeaseKey(sessionId)]);
  });

  test("rejects malformed lease inspection responses", async () => {
    const malformed = fakeRedis([
      ["bad"],
      [2, "", "", "", -1, 0],
      [1, "", "2", "5", 1000, nowMs],
      [1, "worker-a", "0", "5", 1000, nowMs],
      [1, "worker-a", "2", "5", -1, nowMs],
    ]);
    const store = new RedisWorkerLeaseStore(malformed.redis);

    for (let i = 0; i < 5; i += 1) {
      await expect(store.inspect(sessionId)).rejects.toThrow(
        "unexpected worker lease inspect response",
      );
    }
  });
});
