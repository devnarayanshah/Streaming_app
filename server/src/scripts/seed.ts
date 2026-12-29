import { buildIngestUrls } from "../channels/ingest";
import { changeChannelStreamKey } from "../channels/revocation";
import {
  BOOTSTRAP_CHANNEL_SLUG,
  getBootstrapChannel,
  hasActiveStreamKey,
} from "../channels/service";
import { loadConfig } from "../config/env";
import { createDb } from "../db/client";
import { channels } from "../db/schema";
import { createMediaApi } from "../media/client";
import { RedisMediaOutputStore } from "../media/redis-output-store";
import { RedisMediaProgressStore } from "../media/redis-progress-store";
import { RedisMediaStore } from "../media/redis-store";
import { createRedis } from "../redis/client";
import { closeRedis } from "../shutdown";
import { RedisWorkerLeaseStore } from "../workers/lease";

const rotate = process.argv.includes("--rotate");
const revoke = process.argv.includes("--revoke");

if (rotate && revoke) {
  console.error("Use only one of --rotate or --revoke.");
  process.exit(1);
}

const config = loadConfig();
const { db, client } = createDb(config.databaseUrl, { max: 1 });

try {
  await db
    .insert(channels)
    .values({ slug: BOOTSTRAP_CHANNEL_SLUG, title: "Default Channel" })
    .onConflictDoNothing({ target: channels.slug });

  const channel = await getBootstrapChannel(db);
  if (!channel) {
    throw new Error("failed to create or find bootstrap channel");
  }

  if (!rotate && !revoke && (await hasActiveStreamKey(db, channel.id))) {
    console.log(
      `bootstrap channel exists (${channel.id}); an active stream key already exists.`,
    );
    console.log(
      "Run `bun run db:seed --rotate` to replace it or `bun run db:seed --revoke` to revoke it.",
    );
  } else {
    const action = revoke ? "revoke" : "rotate";
    const redis = createRedis(config.redisUrl);
    try {
      const mediaApi = createMediaApi(config.mediaApiUrl);
      const outcome = await changeChannelStreamKey({
        db,
        channelId: channel.id,
        action,
        mediaStore: new RedisMediaStore(redis),
        mediaOutputStore: new RedisMediaOutputStore(redis),
        mediaProgressStore: new RedisMediaProgressStore(redis),
        workerLeaseStore: new RedisWorkerLeaseStore(redis),
        publisherKicker: mediaApi,
        log: (message, meta) => console.error(message, meta ?? {}),
      });
      if (!outcome) {
        throw new Error("failed to change bootstrap stream key");
      }

      if (action === "revoke") {
        console.log(
          `revoked ${outcome.revokedKeyCount} active stream key(s) for bootstrap channel ${channel.id}`,
        );
      } else {
        if (!outcome.issued) {
          throw new Error("failed to issue bootstrap stream key");
        }
        const ingest = buildIngestUrls(config.publicIngest, outcome.issued.streamKey);
        console.log(`${rotate ? "rotated" : "created"} bootstrap channel ${channel.id}`);
        console.log(`stream key (shown once): ${outcome.issued.streamKey}`);
        console.log(`RTMP: ${ingest.rtmp}`);
        console.log(`SRT:  ${ingest.srt}`);
      }

      if (outcome.kickFailed) {
        console.error(
          "warning: one or more active publishers may still be connected; kick them manually in MediaMTX if needed.",
        );
        process.exitCode = 1;
      }
      if (outcome.bindingCleanupPending) {
        console.error(
          "warning: playback binding cleanup is incomplete; the reconciler will retry it.",
        );
        process.exitCode = 1;
      }
    } finally {
      await closeRedis(redis);
    }
  }
} finally {
  await client.end();
}
