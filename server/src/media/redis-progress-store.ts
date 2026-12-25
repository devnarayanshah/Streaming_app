import type Redis from "ioredis";
import {
  SESSION_PROGRESS_TTL_MS,
  sessionProgressKey,
  type MediaProgressInput,
  type MediaProgressObservation,
  type MediaProgressStore,
} from "./progress-store";

// Any change to the byte counter counts as activity, including a reset to 0
// after a reconnect. The TTL is refreshed on each observation so an active
// session keeps its state while abandoned sessions self-expire.
export const OBSERVE_PROGRESS_SCRIPT = `
local key = KEYS[1]
local bytes = ARGV[1]
local nowMs = ARGV[2]
local ttlMs = ARGV[3]

local currentBytes = redis.call("HGET", key, "bytes")
if not currentBytes or currentBytes ~= bytes then
  redis.call("HSET", key, "bytes", bytes, "advancedAt", nowMs)
  redis.call("PEXPIRE", key, ttlMs)
  return {1, tonumber(nowMs)}
end

local advancedAt = tonumber(redis.call("HGET", key, "advancedAt"))
if not advancedAt then
  redis.call("HSET", key, "bytes", bytes, "advancedAt", nowMs)
  redis.call("PEXPIRE", key, ttlMs)
  return {1, tonumber(nowMs)}
end

redis.call("PEXPIRE", key, ttlMs)
return {0, advancedAt}
`;

function parseObserveResult(
  raw: unknown,
  inboundBytes: number,
): MediaProgressObservation {
  if (!Array.isArray(raw) || raw.length < 2) {
    throw new Error("unexpected media progress observation response");
  }
  const advancedCode = Number(raw[0]);
  const advancedAtMs = Number(raw[1]);
  if (
    (advancedCode !== 0 && advancedCode !== 1) ||
    !Number.isFinite(advancedAtMs) ||
    advancedAtMs <= 0
  ) {
    throw new Error("unexpected media progress observation response");
  }
  return {
    inboundBytes,
    lastAdvancedAt: new Date(advancedAtMs),
    advanced: advancedCode === 1,
  };
}

export class RedisMediaProgressStore implements MediaProgressStore {
  constructor(
    private readonly redis: Redis,
    private readonly ttlMs: number = SESSION_PROGRESS_TTL_MS,
  ) {}

  async observe(input: MediaProgressInput): Promise<MediaProgressObservation> {
    const raw = await this.redis.eval(
      OBSERVE_PROGRESS_SCRIPT,
      1,
      sessionProgressKey(input.sessionId),
      String(input.inboundBytes),
      String(input.now.getTime()),
      String(this.ttlMs),
    );
    return parseObserveResult(raw, input.inboundBytes);
  }

  async clearSessionProgress(sessionId: string): Promise<void> {
    await this.redis.del(sessionProgressKey(sessionId));
  }
}
