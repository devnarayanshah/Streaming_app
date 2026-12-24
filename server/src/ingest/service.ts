import { findActiveStreamKeyByHash } from "../channels/service";
import type { Config } from "../config/env";
import type { Db } from "../db/client";
import { SESSION_MEDIA_TTL_SECONDS, type MediaStore } from "../media/store";
import { finalizeSession, startSessionForChannel } from "../streams/service";
import type { PublishDeps } from "./auth";

export function createAuthDeps({
  db,
  mediaStore,
  config,
}: {
  db: Db;
  mediaStore: MediaStore;
  config: Config;
}): PublishDeps {
  return {
    async findChannelIdByKeyHash(keyHash) {
      const key = await findActiveStreamKeyByHash(db, keyHash);
      return key?.channelId ?? null;
    },
    async startSession(channelId) {
      const result = await startSessionForChannel(db, channelId, config.mediaNodeId, {
        reconnectGraceMs: config.reconnectGraceMs,
      });
      if (!result.ok) {
        return { ok: false, reason: result.reason };
      }
      return { ok: true, sessionId: result.session.id, resumed: result.resumed };
    },
    async bindMediaPath(sessionId, mediaPath) {
      await mediaStore.setSessionMediaPath(sessionId, mediaPath, SESSION_MEDIA_TTL_SECONDS);
    },
    async abortSession(sessionId, error) {
      await finalizeSession(db, sessionId, "errored", error);
    },
  };
}
