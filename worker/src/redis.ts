import Redis from "ioredis";

function retryStrategy(times: number): number {
  return Math.min(times * 200, 2000);
}

// Command connection: fail fast so the event loop stays responsive when Redis
// is unavailable. Blocking stream reads use a separate connection.
export function createCommandRedis(url: string): Redis {
  return new Redis(url, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    retryStrategy,
  });
}

export function createBlockingRedis(url: string): Redis {
  return new Redis(url, {
    maxRetriesPerRequest: null,
    enableOfflineQueue: true,
    retryStrategy,
  });
}
