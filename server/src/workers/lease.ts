import type Redis from "ioredis";

export const WORKER_LEASE_KEY_PREFIX = "worker:lease:";
export const WORKER_FENCE_KEY_PREFIX = "worker:fence:";
export const WORKER_LEASE_SEEN_KEY_PREFIX = "worker:lease-seen:";
export const WORKER_LEASE_SEEN_TTL_MS = 60 * 60 * 1000;

export function workerLeaseKey(sessionId: string): string {
  return `${WORKER_LEASE_KEY_PREFIX}${sessionId}`;
}

export function workerFenceKey(sessionId: string): string {
  return `${WORKER_FENCE_KEY_PREFIX}${sessionId}`;
}

export function workerLeaseSeenKey(sessionId: string): string {
  return `${WORKER_LEASE_SEEN_KEY_PREFIX}${sessionId}`;
}

export type LeaseAcquireInput = {
  sessionId: string;
  attempt: number;
  workerId: string;
  ttlMs: number;
};

export type LeaseTokenInput = {
  sessionId: string;
  attempt: number;
  workerId: string;
  fence: number;
};

export type LeaseAcquireResult =
  | { ok: true; fence: number; reused: boolean }
  | { ok: false; reason: "conflict" };

export type LeaseMutationResult =
  | { ok: true }
  | { ok: false; reason: "lease_lost" };

// Acquire is idempotent for the same worker/attempt so an at-least-once job
// replay does not lose its own lease. A new owner always gets a fresh fencing
// token from the monotonic counter. The lease hash expires on its own, which
// is how a crashed worker loses ownership without an explicit release.
// The seen marker records the last successful acquire/renew/release so the
// reconciler can distinguish an active worker from a recently lost one.
export const ACQUIRE_LEASE_SCRIPT = `
local leaseKey = KEYS[1]
local fenceKey = KEYS[2]
local seenKey = KEYS[3]
local owner = ARGV[1]
local attempt = ARGV[2]
local ttlMs = tonumber(ARGV[3])
local nowMs = ARGV[4]
local seenTtlMs = tonumber(ARGV[5])

local currentOwner = redis.call("HGET", leaseKey, "owner")
if currentOwner then
  local currentAttempt = redis.call("HGET", leaseKey, "attempt")
  local currentFence = redis.call("HGET", leaseKey, "fence")
  if currentOwner == owner and currentAttempt == attempt and currentFence then
    redis.call("PEXPIRE", leaseKey, ttlMs)
    redis.call("SET", seenKey, nowMs, "PX", seenTtlMs)
    return {2, tonumber(currentFence)}
  end
  return {0, 0}
end

local fence = redis.call("INCR", fenceKey)
redis.call("HSET", leaseKey, "owner", owner, "attempt", attempt, "fence", fence)
redis.call("PEXPIRE", leaseKey, ttlMs)
redis.call("SET", seenKey, nowMs, "PX", seenTtlMs)
return {1, fence}
`;

// Renew and release both require the exact owner, attempt, and fencing token.
// A worker whose lease expired or was taken over gets lease_lost and must stop.
export const RENEW_LEASE_SCRIPT = `
local leaseKey = KEYS[1]
local seenKey = KEYS[2]
local owner = ARGV[1]
local attempt = ARGV[2]
local fence = ARGV[3]
local ttlMs = tonumber(ARGV[4])
local nowMs = ARGV[5]
local seenTtlMs = tonumber(ARGV[6])

if redis.call("HGET", leaseKey, "owner") ~= owner then return 0 end
if redis.call("HGET", leaseKey, "attempt") ~= attempt then return 0 end
if redis.call("HGET", leaseKey, "fence") ~= fence then return 0 end
redis.call("PEXPIRE", leaseKey, ttlMs)
redis.call("SET", seenKey, nowMs, "PX", seenTtlMs)
return 1
`;

export const RELEASE_LEASE_SCRIPT = `
local leaseKey = KEYS[1]
local seenKey = KEYS[2]
local owner = ARGV[1]
local attempt = ARGV[2]
local fence = ARGV[3]
local nowMs = ARGV[4]
local seenTtlMs = tonumber(ARGV[5])

if redis.call("HGET", leaseKey, "owner") ~= owner then return 0 end
if redis.call("HGET", leaseKey, "attempt") ~= attempt then return 0 end
if redis.call("HGET", leaseKey, "fence") ~= fence then return 0 end
redis.call("DEL", leaseKey)
redis.call("SET", seenKey, nowMs, "PX", seenTtlMs)
return 1
`;

// Non-mutating ownership check used before a worker reports session state
// (for example degradation after a terminal encoder failure). It deliberately
// does not extend the TTL; the key's own expiry still bounds a dead worker.
export const VERIFY_LEASE_SCRIPT = `
local leaseKey = KEYS[1]
local owner = ARGV[1]
local attempt = ARGV[2]
local fence = ARGV[3]

if redis.call("HGET", leaseKey, "owner") ~= owner then return 0 end
if redis.call("HGET", leaseKey, "attempt") ~= attempt then return 0 end
if redis.call("HGET", leaseKey, "fence") ~= fence then return 0 end
return 1
`;

export const INSPECT_LEASE_SCRIPT = `
local leaseKey = KEYS[1]
local seenKey = KEYS[2]
local seenAt = tonumber(redis.call("GET", seenKey) or "0") or 0
if redis.call("EXISTS", leaseKey) == 1 then
  local owner = redis.call("HGET", leaseKey, "owner") or ""
  local attempt = redis.call("HGET", leaseKey, "attempt") or ""
  local fence = redis.call("HGET", leaseKey, "fence") or ""
  local ttlMs = redis.call("PTTL", leaseKey)
  return {1, owner, attempt, fence, ttlMs, seenAt}
end
return {0, "", "", "", -1, seenAt}
`;

export interface WorkerLeaseStore {
  acquire(input: LeaseAcquireInput): Promise<LeaseAcquireResult>;
  renew(input: LeaseTokenInput & { ttlMs: number }): Promise<LeaseMutationResult>;
  release(input: LeaseTokenInput): Promise<LeaseMutationResult>;
  verify(input: LeaseTokenInput): Promise<LeaseMutationResult>;
}

export type WorkerLeaseInspection =
  | {
      state: "active";
      owner: string;
      attempt: number;
      fence: number;
      remainingTtlMs: number;
      lastSeenAt: Date | null;
    }
  | { state: "absent"; lastSeenAt: Date | null };

export interface WorkerLeaseInspector {
  inspect(sessionId: string): Promise<WorkerLeaseInspection>;
  // Session finalization invalidates the lease before deleting Redis
  // bindings, so a late worker publish/refresh CAS cannot recreate them.
  deleteLease(sessionId: string): Promise<void>;
}

function parseAcquireResult(raw: unknown): LeaseAcquireResult {
  if (!Array.isArray(raw) || raw.length < 2) {
    throw new Error("unexpected worker lease acquire response");
  }
  const code = Number(raw[0]);
  const fence = Number(raw[1]);
  if (code === 1 && Number.isInteger(fence) && fence > 0) {
    return { ok: true, fence, reused: false };
  }
  if (code === 2 && Number.isInteger(fence) && fence > 0) {
    return { ok: true, fence, reused: true };
  }
  if (code === 0) {
    return { ok: false, reason: "conflict" };
  }
  throw new Error("unexpected worker lease acquire response");
}

function parseMutationResult(raw: unknown): LeaseMutationResult {
  const code = Number(raw);
  if (code === 1) return { ok: true };
  if (code === 0) return { ok: false, reason: "lease_lost" };
  throw new Error("unexpected worker lease mutation response");
}

function parseInspectionResult(raw: unknown): WorkerLeaseInspection {
  if (!Array.isArray(raw) || raw.length < 6) {
    throw new Error("unexpected worker lease inspect response");
  }
  const state = Number(raw[0]);
  const seenAt = Number(raw[5]);
  const lastSeenAt =
    Number.isFinite(seenAt) && seenAt > 0 ? new Date(seenAt) : null;
  if (state === 0) {
    return { state: "absent", lastSeenAt };
  }
  if (state !== 1) {
    throw new Error("unexpected worker lease inspect response");
  }
  const owner = String(raw[1] ?? "");
  const attempt = Number(raw[2]);
  const fence = Number(raw[3]);
  const remainingTtlMs = Number(raw[4]);
  if (
    !owner ||
    !Number.isInteger(attempt) ||
    attempt < 1 ||
    !Number.isInteger(fence) ||
    fence < 1 ||
    !Number.isFinite(remainingTtlMs) ||
    remainingTtlMs < 0
  ) {
    throw new Error("unexpected worker lease inspect response");
  }
  return {
    state: "active",
    owner,
    attempt,
    fence,
    remainingTtlMs,
    lastSeenAt,
  };
}

export class RedisWorkerLeaseStore
  implements WorkerLeaseStore, WorkerLeaseInspector
{
  constructor(
    private readonly redis: Redis,
    private readonly now: () => number = Date.now,
  ) {}

  async acquire(input: LeaseAcquireInput): Promise<LeaseAcquireResult> {
    const raw = await this.redis.eval(
      ACQUIRE_LEASE_SCRIPT,
      3,
      workerLeaseKey(input.sessionId),
      workerFenceKey(input.sessionId),
      workerLeaseSeenKey(input.sessionId),
      input.workerId,
      String(input.attempt),
      String(input.ttlMs),
      String(this.now()),
      String(WORKER_LEASE_SEEN_TTL_MS),
    );
    return parseAcquireResult(raw);
  }

  async renew(input: LeaseTokenInput & { ttlMs: number }): Promise<LeaseMutationResult> {
    const raw = await this.redis.eval(
      RENEW_LEASE_SCRIPT,
      2,
      workerLeaseKey(input.sessionId),
      workerLeaseSeenKey(input.sessionId),
      input.workerId,
      String(input.attempt),
      String(input.fence),
      String(input.ttlMs),
      String(this.now()),
      String(WORKER_LEASE_SEEN_TTL_MS),
    );
    return parseMutationResult(raw);
  }

  async release(input: LeaseTokenInput): Promise<LeaseMutationResult> {
    const raw = await this.redis.eval(
      RELEASE_LEASE_SCRIPT,
      2,
      workerLeaseKey(input.sessionId),
      workerLeaseSeenKey(input.sessionId),
      input.workerId,
      String(input.attempt),
      String(input.fence),
      String(this.now()),
      String(WORKER_LEASE_SEEN_TTL_MS),
    );
    return parseMutationResult(raw);
  }

  async verify(input: LeaseTokenInput): Promise<LeaseMutationResult> {
    const raw = await this.redis.eval(
      VERIFY_LEASE_SCRIPT,
      1,
      workerLeaseKey(input.sessionId),
      input.workerId,
      String(input.attempt),
      String(input.fence),
    );
    return parseMutationResult(raw);
  }

  async inspect(sessionId: string): Promise<WorkerLeaseInspection> {
    const raw = await this.redis.eval(
      INSPECT_LEASE_SCRIPT,
      2,
      workerLeaseKey(sessionId),
      workerLeaseSeenKey(sessionId),
    );
    return parseInspectionResult(raw);
  }

  async deleteLease(sessionId: string): Promise<void> {
    await this.redis.del(workerLeaseKey(sessionId));
  }
}
