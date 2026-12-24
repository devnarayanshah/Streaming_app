import type Redis from "ioredis";

export const WORKER_LEASE_KEY_PREFIX = "worker:lease:";
export const WORKER_FENCE_KEY_PREFIX = "worker:fence:";

export function workerLeaseKey(sessionId: string): string {
  return `${WORKER_LEASE_KEY_PREFIX}${sessionId}`;
}

export function workerFenceKey(sessionId: string): string {
  return `${WORKER_FENCE_KEY_PREFIX}${sessionId}`;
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
export const ACQUIRE_LEASE_SCRIPT = `
local leaseKey = KEYS[1]
local fenceKey = KEYS[2]
local owner = ARGV[1]
local attempt = ARGV[2]
local ttlMs = tonumber(ARGV[3])

local currentOwner = redis.call("HGET", leaseKey, "owner")
if currentOwner then
  local currentAttempt = redis.call("HGET", leaseKey, "attempt")
  local currentFence = redis.call("HGET", leaseKey, "fence")
  if currentOwner == owner and currentAttempt == attempt and currentFence then
    redis.call("PEXPIRE", leaseKey, ttlMs)
    return {2, tonumber(currentFence)}
  end
  return {0, 0}
end

local fence = redis.call("INCR", fenceKey)
redis.call("HSET", leaseKey, "owner", owner, "attempt", attempt, "fence", fence)
redis.call("PEXPIRE", leaseKey, ttlMs)
return {1, fence}
`;

// Renew and release both require the exact owner, attempt, and fencing token.
// A worker whose lease expired or was taken over gets lease_lost and must stop.
export const RENEW_LEASE_SCRIPT = `
local leaseKey = KEYS[1]
local owner = ARGV[1]
local attempt = ARGV[2]
local fence = ARGV[3]
local ttlMs = tonumber(ARGV[4])

if redis.call("HGET", leaseKey, "owner") ~= owner then return 0 end
if redis.call("HGET", leaseKey, "attempt") ~= attempt then return 0 end
if redis.call("HGET", leaseKey, "fence") ~= fence then return 0 end
redis.call("PEXPIRE", leaseKey, ttlMs)
return 1
`;

export const RELEASE_LEASE_SCRIPT = `
local leaseKey = KEYS[1]
local owner = ARGV[1]
local attempt = ARGV[2]
local fence = ARGV[3]

if redis.call("HGET", leaseKey, "owner") ~= owner then return 0 end
if redis.call("HGET", leaseKey, "attempt") ~= attempt then return 0 end
if redis.call("HGET", leaseKey, "fence") ~= fence then return 0 end
redis.call("DEL", leaseKey)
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

export interface WorkerLeaseStore {
  acquire(input: LeaseAcquireInput): Promise<LeaseAcquireResult>;
  renew(input: LeaseTokenInput & { ttlMs: number }): Promise<LeaseMutationResult>;
  release(input: LeaseTokenInput): Promise<LeaseMutationResult>;
  verify(input: LeaseTokenInput): Promise<LeaseMutationResult>;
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

export class RedisWorkerLeaseStore implements WorkerLeaseStore {
  constructor(private readonly redis: Redis) {}

  async acquire(input: LeaseAcquireInput): Promise<LeaseAcquireResult> {
    const raw = await this.redis.eval(
      ACQUIRE_LEASE_SCRIPT,
      2,
      workerLeaseKey(input.sessionId),
      workerFenceKey(input.sessionId),
      input.workerId,
      String(input.attempt),
      String(input.ttlMs),
    );
    return parseAcquireResult(raw);
  }

  async renew(input: LeaseTokenInput & { ttlMs: number }): Promise<LeaseMutationResult> {
    const raw = await this.redis.eval(
      RENEW_LEASE_SCRIPT,
      1,
      workerLeaseKey(input.sessionId),
      input.workerId,
      String(input.attempt),
      String(input.fence),
      String(input.ttlMs),
    );
    return parseMutationResult(raw);
  }

  async release(input: LeaseTokenInput): Promise<LeaseMutationResult> {
    const raw = await this.redis.eval(
      RELEASE_LEASE_SCRIPT,
      1,
      workerLeaseKey(input.sessionId),
      input.workerId,
      String(input.attempt),
      String(input.fence),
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
}
