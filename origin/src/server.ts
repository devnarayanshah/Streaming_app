import type Redis from "ioredis";
import type { OriginConfig } from "./config";
import { createHandler } from "./handler";
import { sessionMediaKey } from "./hls";
import { createCachedMediaPathLookup } from "./mapping";

export function startServer({ config, redis }: { config: OriginConfig; redis: Redis }) {
  const getMediaPath = createCachedMediaPathLookup({
    async lookup(sessionId) {
      try {
        return await redis.get(sessionMediaKey(sessionId));
      } catch (error) {
        console.error("hls lookup failed", {
          name: error instanceof Error ? error.name : "unknown",
        });
        throw error;
      }
    },
    log: (message, meta) => console.error(message, meta ?? {}),
  });

  const handler = createHandler({
    hlsRoot: config.hlsRoot,
    corsOrigins: config.corsOrigins,
    getMediaPath,
  });

  return Bun.serve({
    port: config.port,
    hostname: config.host,
    fetch: handler,
  });
}
