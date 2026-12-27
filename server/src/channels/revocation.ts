import type { Db } from "../db/client";
import { isValidMediaPath } from "../ingest/auth";
import type {
  MediaPublisherKicker,
  PublisherKickResult,
} from "../media/client";
import type { MediaOutputStore } from "../media/output-store";
import type { MediaProgressStore } from "../media/progress-store";
import type { MediaStore } from "../media/store";
import {
  findActiveSessionByChannelId,
  markSessionBindingsCleaned,
} from "../streams/service";
import {
  changeStreamKey,
  type IssuedStreamKey,
  type StreamKeyAction,
  type StreamKeyChange,
} from "./service";

export type StreamKeyChangeOutcome = {
  action: StreamKeyAction;
  channelId: string;
  issued: IssuedStreamKey | null;
  revokedKeyCount: number;
  endedSessionIds: string[];
  publisherKicked: boolean;
  kickFailed: boolean;
  bindingCleanupPending: boolean;
};

export type StreamKeyChangeServices = {
  changeStreamKey: (db: Db, input: {
    channelId: string;
    action: StreamKeyAction;
    now?: Date;
  }) => Promise<StreamKeyChange | null>;
  findActiveSessionByChannelId: (
    db: Db,
    channelId: string,
  ) => Promise<{ id: string } | null>;
  markSessionBindingsCleaned: (
    db: Db,
    sessionId: string,
    now?: Date,
  ) => Promise<void>;
};

const defaultServices: StreamKeyChangeServices = {
  changeStreamKey,
  findActiveSessionByChannelId,
  markSessionBindingsCleaned,
};

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

// Revokes/rotates the channel key in Postgres, then terminates matching
// MediaMTX publishers and removes Redis playback bindings. DB changes are
// authoritative: kick and Redis cleanup failures are reported so callers can
// warn and the reconciler can retry binding cleanup.
export async function changeChannelStreamKey({
  db,
  channelId,
  action,
  mediaStore,
  mediaOutputStore,
  mediaProgressStore,
  workerLeaseStore,
  publisherKicker,
  now = () => new Date(),
  log = () => {},
  services: serviceOverrides,
}: {
  db: Db;
  channelId: string;
  action: StreamKeyAction;
  mediaStore: Pick<MediaStore, "getSessionMediaPath" | "deleteSessionMediaPath">;
  mediaOutputStore?: Pick<MediaOutputStore, "deleteSessionOutputPath">;
  mediaProgressStore?: Pick<MediaProgressStore, "clearSessionProgress">;
  workerLeaseStore?: { deleteLease(sessionId: string): Promise<void> };
  publisherKicker: MediaPublisherKicker;
  now?: () => Date;
  log?: (message: string, meta?: Record<string, unknown>) => void;
  services?: Partial<StreamKeyChangeServices>;
}): Promise<StreamKeyChangeOutcome | null> {
  const services: StreamKeyChangeServices = {
    ...defaultServices,
    ...serviceOverrides,
  };

  // Read the active session and its Redis binding before the transaction: the
  // reconciler may delete the binding as soon as the session becomes offline,
  // and we still need the path to kick any connected publisher.
  let preflightSessionId: string | null = null;
  const mediaPathsBySession = new Map<string, string>();
  try {
    const session = await services.findActiveSessionByChannelId(db, channelId);
    if (session) {
      preflightSessionId = session.id;
      try {
        const mediaPath = await mediaStore.getSessionMediaPath(session.id);
        if (mediaPath && isValidMediaPath(mediaPath)) {
          mediaPathsBySession.set(session.id, mediaPath);
        }
      } catch (error) {
        log("failed to read active media binding before stream key change", {
          channelId,
          sessionId: session.id,
          name: errorName(error),
        });
      }
    }
  } catch (error) {
    log("failed to find active session before stream key change", {
      channelId,
      name: errorName(error),
    });
  }

  const changed = await services.changeStreamKey(db, {
    channelId,
    action,
    now: now(),
  });
  if (!changed) return null;

  const candidateSessionIds = new Set(changed.endedSessionIds);
  if (preflightSessionId) candidateSessionIds.add(preflightSessionId);

  // A session may have started between preflight and the transaction (and was
  // then ended inside it). Read every ended session binding so it is kicked and
  // cleaned even when it was not visible during preflight.
  let pathLookupFailed = false;
  for (const sessionId of candidateSessionIds) {
    if (mediaPathsBySession.has(sessionId)) continue;
    try {
      const mediaPath = await mediaStore.getSessionMediaPath(sessionId);
      if (mediaPath && isValidMediaPath(mediaPath)) {
        mediaPathsBySession.set(sessionId, mediaPath);
      }
    } catch (error) {
      pathLookupFailed = true;
      log("failed to read media binding for stream key change", {
        channelId,
        sessionId,
        name: errorName(error),
      });
    }
  }

  let publisherKicked = false;
  let kickFailed = pathLookupFailed;
  for (const mediaPath of new Set(mediaPathsBySession.values())) {
    let result: PublisherKickResult;
    try {
      result = await publisherKicker.kickPublishers(mediaPath);
    } catch (error) {
      kickFailed = true;
      log("failed to kick publishers for changed stream key", {
        channelId,
        name: errorName(error),
      });
      continue;
    }
    if (result.kicked > 0) publisherKicked = true;
    if (result.failed > 0) kickFailed = true;
  }

  let bindingCleanupPending = false;
  const cleanupAt = now();
  for (const sessionId of candidateSessionIds) {
    let cleaned = true;

    // Drop worker ownership before deleting bindings so an in-flight binding
    // publish/refresh CAS cannot recreate them after cleanup.
    if (workerLeaseStore) {
      try {
        await workerLeaseStore.deleteLease(sessionId);
      } catch (error) {
        cleaned = false;
        log("failed to delete worker lease for changed stream key", {
          channelId,
          sessionId,
          name: errorName(error),
        });
      }
    }

    try {
      await mediaStore.deleteSessionMediaPath(sessionId);
    } catch (error) {
      cleaned = false;
      log("failed to delete media binding for changed stream key", {
        channelId,
        sessionId,
        name: errorName(error),
      });
    }

    if (mediaOutputStore) {
      try {
        await mediaOutputStore.deleteSessionOutputPath(sessionId);
      } catch (error) {
        cleaned = false;
        log("failed to delete media output binding for changed stream key", {
          channelId,
          sessionId,
          name: errorName(error),
        });
      }
    }

    // Progress state is best-effort like the reconciler's cleanup: a failure
    // is logged but does not keep the whole binding cleanup pending.
    if (mediaProgressStore) {
      try {
        await mediaProgressStore.clearSessionProgress(sessionId);
      } catch (error) {
        log("failed to clear media progress for changed stream key", {
          channelId,
          sessionId,
          name: errorName(error),
        });
      }
    }

    if (cleaned) {
      try {
        await services.markSessionBindingsCleaned(db, sessionId, cleanupAt);
      } catch (error) {
        cleaned = false;
        log("failed to mark stream session bindings cleaned", {
          channelId,
          sessionId,
          name: errorName(error),
        });
      }
    }

    if (!cleaned) bindingCleanupPending = true;
  }

  return {
    action: changed.action,
    channelId: changed.channelId,
    issued: changed.issued,
    revokedKeyCount: changed.revokedKeyCount,
    endedSessionIds: changed.endedSessionIds,
    publisherKicked,
    kickFailed,
    bindingCleanupPending,
  };
}
