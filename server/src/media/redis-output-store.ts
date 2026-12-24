import type Redis from "ioredis";
import { sessionOutputKey, type MediaOutputStore } from "./output-store";

export class RedisMediaOutputStore implements MediaOutputStore {
  constructor(private readonly redis: Redis) {}

  async setSessionOutputPath(sessionId: string, outputPath: string, ttlSeconds: number) {
    await this.redis.set(sessionOutputKey(sessionId), outputPath, "EX", ttlSeconds);
  }

  async getSessionOutputPath(sessionId: string): Promise<string | null> {
    return this.redis.get(sessionOutputKey(sessionId));
  }

  async deleteSessionOutputPath(sessionId: string): Promise<void> {
    await this.redis.del(sessionOutputKey(sessionId));
  }
}
