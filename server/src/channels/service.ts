import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/client";
import { channels, streamKeys } from "../db/schema";
import { generateStreamKey, hashStreamKey } from "./keys";

export const BOOTSTRAP_CHANNEL_SLUG = "default";

export async function getBootstrapChannel(db: Db) {
  const [channel] = await db
    .select()
    .from(channels)
    .where(eq(channels.slug, BOOTSTRAP_CHANNEL_SLUG))
    .limit(1);
  return channel ?? null;
}

export async function findActiveStreamKeyByHash(db: Db, keyHash: string) {
  const [key] = await db
    .select({ keyId: streamKeys.id, channelId: streamKeys.channelId })
    .from(streamKeys)
    .where(and(eq(streamKeys.keyHash, keyHash), isNull(streamKeys.revokedAt)))
    .limit(1);
  return key ?? null;
}

// Resolve the channel for a path credential even if the key was rotated after
// the active session started; the session's Redis media binding still proves
// ownership of the path.
export async function findChannelIdByKeyHash(db: Db, keyHash: string) {
  const [key] = await db
    .select({ channelId: streamKeys.channelId })
    .from(streamKeys)
    .where(eq(streamKeys.keyHash, keyHash))
    .limit(1);
  return key?.channelId ?? null;
}

export async function hasActiveStreamKey(db: Db, channelId: string): Promise<boolean> {
  const [key] = await db
    .select({ id: streamKeys.id })
    .from(streamKeys)
    .where(and(eq(streamKeys.channelId, channelId), isNull(streamKeys.revokedAt)))
    .limit(1);
  return Boolean(key);
}

export type IssuedStreamKey = {
  keyId: string;
  streamKey: string;
  channelId: string;
};

// Issues a new key and revokes the previous one in one transaction. Locking the
// channel row serializes concurrent rotations for the same channel.
export async function rotateStreamKey(db: Db, channelId: string): Promise<IssuedStreamKey | null> {
  return db.transaction(async (tx) => {
    const [channel] = await tx
      .select({ id: channels.id })
      .from(channels)
      .where(eq(channels.id, channelId))
      .for("update");

    if (!channel) return null;

    await tx
      .update(streamKeys)
      .set({ revokedAt: new Date() })
      .where(and(eq(streamKeys.channelId, channelId), isNull(streamKeys.revokedAt)));

    const streamKey = generateStreamKey();
    const [issued] = await tx
      .insert(streamKeys)
      .values({ channelId, keyHash: hashStreamKey(streamKey) })
      .returning({ id: streamKeys.id });

    if (!issued) {
      throw new Error("failed to issue stream key");
    }

    return { keyId: issued.id, streamKey, channelId };
  });
}
