import { loadOriginConfig } from "./config";
import { createRedis } from "./redis";
import { startServer } from "./server";

const config = loadOriginConfig();
const redis = createRedis(config.redisUrl);
const server = startServer({ config, redis });

console.log(`HLS origin listening on ${server.hostname}:${server.port}`);

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  server.stop(true);
  await redis.quit().catch(() => redis.disconnect());
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
