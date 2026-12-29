import type Redis from "ioredis";

export const VIEWER_PRESENCE_KEY_PREFIX = "presence:viewers:";
export const VIEWER_PRESENCE_TTL_MS = 30_000;
export const VIEWER_HEARTBEAT_INTERVAL_MS = 15_000;
export const MAX_TRACKED_VIEWERS_PER_STREAM = 100_000;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function viewerPresenceKey(streamId: string): string {
  return `${VIEWER_PRESENCE_KEY_PREFIX}${streamId}`;
}

export interface ViewerPresenceStore {
  heartbeat(streamId: string, viewerId: string): Promise<number>;
  countActiveViewers(streamId: string): Promise<number>;
}

// Members are viewer UUIDs scored by their expiry timestamp. Pruning by score
// keeps the count approximate with bounded memory: a viewer counts while its
// score is in the future, stale members are removed on the next touch, and the
// least-recently-seen members are evicted if a stream exceeds the cap. The key
// TTL is twice the viewer TTL so an abandoned stream key expires on its own.
export const TOUCH_VIEWER_SCRIPT = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local ttlMs = tonumber(ARGV[2])
local maxViewers = tonumber(ARGV[3])
local viewerId = ARGV[4]

redis.call("ZREMRANGEBYSCORE", key, "-inf", now)
redis.call("ZADD", key, now + ttlMs, viewerId)
local count = redis.call("ZCARD", key)
if count > maxViewers then
  redis.call("ZREMRANGEBYRANK", key, 0, count - maxViewers - 1)
  count = maxViewers
end
redis.call("PEXPIRE", key, ttlMs * 2)
return count
`;

function parseCount(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value !== "") return Number(value);
  return Number.NaN;
}

export class RedisViewerPresenceStore implements ViewerPresenceStore {
  constructor(
    private readonly redis: Pick<Redis, "eval" | "zcount">,
    private readonly now: () => number = Date.now,
  ) {}

  async heartbeat(streamId: string, viewerId: string): Promise<number> {
    if (!UUID_RE.test(viewerId)) {
      throw new Error("invalid viewer id");
    }
    const raw = await this.redis.eval(
      TOUCH_VIEWER_SCRIPT,
      1,
      viewerPresenceKey(streamId),
      String(this.now()),
      String(VIEWER_PRESENCE_TTL_MS),
      String(MAX_TRACKED_VIEWERS_PER_STREAM),
      viewerId,
    );
    const count = parseCount(raw);
    if (
      !Number.isSafeInteger(count) ||
      count < 1 ||
      count > MAX_TRACKED_VIEWERS_PER_STREAM
    ) {
      throw new Error("unexpected viewer presence response");
    }
    return count;
  }

  async countActiveViewers(streamId: string): Promise<number> {
    const raw = await this.redis.zcount(
      viewerPresenceKey(streamId),
      `(${this.now()}`,
      "+inf",
    );
    const count = parseCount(raw);
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error("unexpected viewer presence count response");
    }
    return count;
  }
}
