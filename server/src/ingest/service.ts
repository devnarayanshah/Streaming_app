import { findActiveStreamKeyByHash } from "../channels/service";
import type { Config } from "../config/env";
import type { Db } from "../db/client";
import { SESSION_MEDIA_TTL_SECONDS, type MediaStore } from "../media/store";
import {
  clearSessionBindingsCleaned,
  finalizeSession,
  isActiveSession,
  startSessionForChannel,
} from "../streams/service";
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
    async findActiveKeyByHash(keyHash) {
      return findActiveStreamKeyByHash(db, keyHash);
    },
    async startSession({ channelId, keyId }) {
      const result = await startSessionForChannel(db, channelId, config.mediaNodeId, {
        keyId,
        reconnectGraceMs: config.reconnectGraceMs,
      });
      if (!result.ok) {
        return { ok: false, reason: result.reason };
      }
      return { ok: true, sessionId: result.session.id, resumed: result.resumed };
    },
    async bindMediaPath(sessionId, mediaPath) {
      await mediaStore.setSessionMediaPath(sessionId, mediaPath, SESSION_MEDIA_TTL_SECONDS);
      if (await isActiveSession(db, sessionId)) {
        return "bound";
      }

      // A concurrent rotation/revocation ended the session after it was
      // created. Remove the newly written binding; if cleanup fails, the
      // reconciler will retry because the finalized session is not marked
      // bindings-cleaned.
      try {
        await mediaStore.deleteSessionMediaPath(sessionId);
      } catch (error) {
        console.error("failed to clean up inactive media binding", {
          sessionId,
          name: error instanceof Error ? error.name : "unknown",
        });
        try {
          await clearSessionBindingsCleaned(db, sessionId);
        } catch (resetError) {
          console.error("failed to schedule inactive media binding cleanup", {
            sessionId,
            name: resetError instanceof Error ? resetError.name : "unknown",
          });
        }
      }
      return "inactive";
    },
    async abortSession(sessionId, error) {
      await finalizeSession(db, sessionId, "errored", error);
    },
  };
}
