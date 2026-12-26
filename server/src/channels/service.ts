import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "../db/client";
import { channels, streamKeys, streamSessions } from "../db/schema";
import { ACTIVE_SESSION_STATUSES } from "../streams/service";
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

export type StreamKeyAction = "rotate" | "revoke";

export type StreamKeyChange = {
  channelId: string;
  action: StreamKeyAction;
  issued: IssuedStreamKey | null;
  revokedKeyCount: number;
  endedSessionIds: string[];
};

// Revokes active keys, optionally issues a new one, and ends any active
// session in one transaction. Locking the channel row serializes concurrent
// changes with publish authentication, which takes the same lock before
// checking that its key is still active.
export async function changeStreamKey(
  db: Db,
  input: { channelId: string; action: StreamKeyAction; now?: Date },
): Promise<StreamKeyChange | null> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [channel] = await tx
      .select({ id: channels.id })
      .from(channels)
      .where(eq(channels.id, input.channelId))
      .for("update");

    if (!channel) return null;

    const revoked = await tx
      .update(streamKeys)
      .set({ revokedAt: now })
      .where(and(eq(streamKeys.channelId, input.channelId), isNull(streamKeys.revokedAt)))
      .returning({ id: streamKeys.id });

    let issued: IssuedStreamKey | null = null;
    if (input.action === "rotate") {
      const streamKey = generateStreamKey();
      const [row] = await tx
        .insert(streamKeys)
        .values({ channelId: input.channelId, keyHash: hashStreamKey(streamKey) })
        .returning({ id: streamKeys.id });

      if (!row) {
        throw new Error("failed to issue stream key");
      }

      issued = { keyId: row.id, streamKey, channelId: input.channelId };
    }

    const ended = await tx
      .update(streamSessions)
      .set({
        status: "offline",
        endedAt: now,
        error: "stream_key_revoked",
        // Ensure the reconciler retries binding cleanup if the caller cannot
        // delete Redis bindings immediately after this transaction commits.
        bindingsDeletedAt: null,
      })
      .where(
        and(
          eq(streamSessions.channelId, input.channelId),
          inArray(streamSessions.status, ACTIVE_SESSION_STATUSES),
        ),
      )
      .returning({ id: streamSessions.id });

    return {
      channelId: input.channelId,
      action: input.action,
      issued,
      revokedKeyCount: revoked.length,
      endedSessionIds: ended.map((session) => session.id),
    };
  });
}
