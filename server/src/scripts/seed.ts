import { buildIngestUrls } from "../channels/ingest";
import {
  BOOTSTRAP_CHANNEL_SLUG,
  getBootstrapChannel,
  hasActiveStreamKey,
  rotateStreamKey,
} from "../channels/service";
import { loadConfig } from "../config/env";
import { createDb } from "../db/client";
import { channels } from "../db/schema";

const config = loadConfig();
const { db, client } = createDb(config.databaseUrl, { max: 1 });
const rotate = process.argv.includes("--rotate");

try {
  await db
    .insert(channels)
    .values({ slug: BOOTSTRAP_CHANNEL_SLUG, title: "Default Channel" })
    .onConflictDoNothing({ target: channels.slug });

  const channel = await getBootstrapChannel(db);
  if (!channel) {
    throw new Error("failed to create or find bootstrap channel");
  }

  if (!rotate && (await hasActiveStreamKey(db, channel.id))) {
    console.log(
      `bootstrap channel exists (${channel.id}); an active stream key already exists.`,
    );
    console.log("Run `bun run db:seed --rotate` to revoke it and generate a new one.");
  } else {
    const issued = await rotateStreamKey(db, channel.id);
    if (!issued) {
      throw new Error("failed to issue bootstrap stream key");
    }

    const ingest = buildIngestUrls(config.publicIngest, issued.streamKey);
    console.log(`${rotate ? "rotated" : "created"} bootstrap channel ${channel.id}`);
    console.log(`stream key (shown once): ${issued.streamKey}`);
    console.log(`RTMP: ${ingest.rtmp}`);
    console.log(`SRT:  ${ingest.srt}`);
  }
} finally {
  await client.end();
}
