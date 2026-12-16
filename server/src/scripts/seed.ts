import { and, eq, isNull } from "drizzle-orm";
import { generateStreamKey, hashStreamKey } from "../channels/keys";
import { loadConfig } from "../config";
import { createDb } from "../db/client";
import { channels, streamKeys } from "../db/schema";

const config = loadConfig();
const { db, client } = createDb(config.databaseUrl, { max: 1 });
const rotate = process.argv.includes("--rotate");
const BOOTSTRAP_SLUG = "default";

try {
  const result = await db.transaction(async (tx) => {
    await tx
      .insert(channels)
      .values({ slug: BOOTSTRAP_SLUG, title: "Default Channel" })
      .onConflictDoNothing({ target: channels.slug });

    const [channel] = await tx
      .select()
      .from(channels)
      .where(eq(channels.slug, BOOTSTRAP_SLUG))
      .limit(1);

    if (!channel) {
      throw new Error("failed to create or find bootstrap channel");
    }

    const existing = await tx
      .select({ id: streamKeys.id })
      .from(streamKeys)
      .where(and(eq(streamKeys.channelId, channel.id), isNull(streamKeys.revokedAt)))
      .limit(1);

    if (existing.length > 0 && !rotate) {
      return { channel, streamKey: null as string | null, rotated: false };
    }

    if (rotate) {
      await tx
        .update(streamKeys)
        .set({ revokedAt: new Date() })
        .where(and(eq(streamKeys.channelId, channel.id), isNull(streamKeys.revokedAt)));
    }

    const streamKey = generateStreamKey();
    await tx.insert(streamKeys).values({
      channelId: channel.id,
      keyHash: hashStreamKey(streamKey),
    });

    return { channel, streamKey, rotated: rotate };
  });

  if (!result.streamKey) {
    console.log(`bootstrap channel exists (${result.channel.id}); an active stream key already exists.`);
    console.log("Run `bun run db:seed --rotate` to revoke it and generate a new one.");
  } else {
    const key = result.streamKey;
    console.log(`${result.rotated ? "rotated" : "created"} bootstrap channel ${result.channel.id}`);
    console.log(`stream key (shown once): ${key}`);
    console.log(`RTMP: ${config.publicIngest.rtmp}/live/${key}`);
    console.log(`SRT:  ${config.publicIngest.srt}?streamid=live/${key}`);
  }
} finally {
  await client.end();
}
