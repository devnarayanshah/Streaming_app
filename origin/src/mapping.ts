import { validateMediaPath, validateWorkerOutputPath } from "./hls";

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
function createCachedLookup(
  {
    lookup,
    staleTtlMs = 5 * 60 * 1000,
    maxEntries = 4096,
    now = Date.now,
    log = () => {},
  }: CachedLookupOptions,
  validate: (sessionId: string, value: string | null) => string | null,
): MediaPathLookup {
  const cache = new Map<string, CacheEntry>();

  const remember = (sessionId: string, path: string) => {
    // Delete before set so a cache hit/update moves the entry to the most
    // recently used position instead of keeping its original insertion order.
    if (cache.delete(sessionId)) {
      cache.set(sessionId, { path, staleUntil: now() + staleTtlMs });
      return;
    }
    if (maxEntries > 0 && cache.size >= maxEntries) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    cache.set(sessionId, { path, staleUntil: now() + staleTtlMs });
  };

  return async (sessionId) => {
    try {
      const path = await lookup(sessionId);
      const valid = validate(sessionId, path);
      if (valid === null) {
        cache.delete(sessionId);
        return null;
      }
      remember(sessionId, valid);
      return valid;
    } catch (error) {
      const entry = cache.get(sessionId);
      if (entry && now() <= entry.staleUntil) {
        // A stale-window hit still counts as a use for LRU eviction, without
        // extending the bounded stale window itself.
        cache.delete(sessionId);
        cache.set(sessionId, entry);
        log("using cached hls mapping during redis outage", { sessionId });
        return entry.path;
      }
      throw error;
    }
  };
}

export function createCachedMediaPathLookup(options: CachedLookupOptions): MediaPathLookup {
  return createCachedLookup(options, (_sessionId, value) => validateMediaPath(value));
}

export function createCachedOutputPathLookup(options: CachedLookupOptions): MediaPathLookup {
  return createCachedLookup(options, (sessionId, value) =>
    validateWorkerOutputPath(sessionId, value) ? value : null,
  );
}
