import type Redis from "ioredis";

export interface ReconcilerLock {
  acquire(owner: string, ttlMs: number): Promise<boolean>;
  refresh(owner: string, ttlMs: number): Promise<boolean>;
  release(owner: string): Promise<void>;
}

const REFRESH_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
end
return 0
`;

const RELEASE_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

// A compare-and-expire lease. If the API replica dies, another replica can
// take over after the TTL instead of running two reconcilers forever.
export class RedisReconcilerLock implements ReconcilerLock {
  constructor(
    private readonly redis: Redis,
    private readonly key: string,
  ) {}

  async acquire(owner: string, ttlMs: number): Promise<boolean> {
    const result = await this.redis.set(this.key, owner, "PX", ttlMs, "NX");
    return result === "OK";
  }

  async refresh(owner: string, ttlMs: number): Promise<boolean> {
    const result = await this.redis.eval(REFRESH_SCRIPT, 1, this.key, owner, String(ttlMs));
    return result === 1;
  }

  async release(owner: string): Promise<void> {
    await this.redis.eval(RELEASE_SCRIPT, 1, this.key, owner);
  }
}
