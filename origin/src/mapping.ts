import { validateMediaPath } from "./hls";

export type MediaPathLookup = (sessionId: string) => Promise<string | null>;

export type CachedLookupOptions = {
  lookup: MediaPathLookup;
  staleTtlMs?: number;
  maxEntries?: number;
  now?: () => number;
  log?: (message: string, meta?: Record<string, unknown>) => void;
};

type CacheEntry = {
  path: string;
  staleUntil: number;
};

// The Redis mapping is authoritative while Redis is healthy: every request
// still checks it so ended sessions stop immediately. If Redis is temporarily
// unreachable, viewers already watching continue with the last valid mapping
// for a bounded stale window instead of getting 503s mid-stream.
export function createCachedMediaPathLookup({
  lookup,
  staleTtlMs = 5 * 60 * 1000,
  maxEntries = 4096,
  now = Date.now,
  log = () => {},
}: CachedLookupOptions): MediaPathLookup {
  const cache = new Map<string, CacheEntry>();

  const remember = (sessionId: string, path: string) => {
    if (maxEntries > 0 && cache.size >= maxEntries && !cache.has(sessionId)) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    cache.set(sessionId, { path, staleUntil: now() + staleTtlMs });
  };

  return async (sessionId) => {
    try {
      const path = await lookup(sessionId);
      const valid = validateMediaPath(path);
      if (valid === null) {
        cache.delete(sessionId);
        return null;
      }
      remember(sessionId, valid);
      return valid;
    } catch (error) {
      const entry = cache.get(sessionId);
      if (entry && now() <= entry.staleUntil) {
        log("using cached hls mapping during redis outage", { sessionId });
        return entry.path;
      }
      throw error;
    }
  };
}
