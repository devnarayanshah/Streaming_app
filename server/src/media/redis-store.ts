import type Redis from "ioredis";
import { sessionMediaKey, type MediaStore } from "./store";

export class RedisMediaStore implements MediaStore {
  constructor(private readonly redis: Redis) {}

  async setSessionMediaPath(sessionId: string, mediaPath: string, ttlSeconds: number) {
    await this.redis.set(sessionMediaKey(sessionId), mediaPath, "EX", ttlSeconds);
  }

  async getSessionMediaPath(sessionId: string): Promise<string | null> {
    return this.redis.get(sessionMediaKey(sessionId));
  }

  async refreshSessionMediaPath(
    sessionId: string,
    ttlSeconds: number,
  ): Promise<boolean> {
    const result = await this.redis.expire(
      sessionMediaKey(sessionId),
      ttlSeconds,
    );
    return result === 1;
  }

  async deleteSessionMediaPath(sessionId: string): Promise<void> {
    await this.redis.del(sessionMediaKey(sessionId));
  }
}
