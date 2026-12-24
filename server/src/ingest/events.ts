import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { hashStreamKey } from "../channels/keys";
import type { Config } from "../config/env";
import type { StreamSessionStatus } from "../db/schema";
import type { MediaStore } from "../media/store";
import { ACTIVE_SESSION_STATUSES } from "../streams/service";
import { parsePublishStreamKey } from "./auth";
import type { IngestEvent, IngestEventType } from "./schemas";

export type SignatureCheck =
  | { ok: true }
  | { ok: false; code: "invalid_signature" | "invalid_timestamp" | "stale_timestamp" };

export function computeIngestEventSignature(
  secret: string,
  timestamp: string,
  rawBody: string,
): string {
  return createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`, "utf8")
    .digest("hex");
}

export function verifySignedIngestEvent({
  secret,
  timestamp,
  signature,
  rawBody,
  nowMs,
  maxSkewMs,
}: {
  secret: string;
  timestamp: string | null | undefined;
  signature: string | null | undefined;
  rawBody: string;
  nowMs: number;
  maxSkewMs: number;
}): SignatureCheck {
  const timestampValue = timestamp?.trim() ?? "";
  if (!/^\d{1,12}$/.test(timestampValue)) {
    return { ok: false, code: "invalid_timestamp" };
  }
  const timestampSeconds = Number(timestampValue);
  if (!Number.isSafeInteger(timestampSeconds)) {
    return { ok: false, code: "invalid_timestamp" };
  }

  const signatureValue = signature?.trim() ?? "";
  if (!/^[0-9a-fA-F]{64}$/.test(signatureValue)) {
    return { ok: false, code: "invalid_signature" };
  }
  const expected = Buffer.from(
    computeIngestEventSignature(secret, timestampValue, rawBody),
    "hex",
  );
  const provided = Buffer.from(signatureValue, "hex");
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return { ok: false, code: "invalid_signature" };
  }

  if (Math.abs(nowMs - timestampSeconds * 1000) > maxSkewMs) {
    return { ok: false, code: "stale_timestamp" };
  }
  return { ok: true };
}

export function hashEventPath(path: string): string {
  return createHash("sha256").update(path, "utf8").digest("hex");
}

export type IngestEventSessionState = {
  status: StreamSessionStatus;
  startedAt: Date;
  endingAt: Date | null;
  lastEventAt: Date | null;
};

export type IngestEventTransition = "none" | "mark_live" | "mark_ending";

export type IngestEventPlan = {
  transition: IngestEventTransition;
  enqueue: boolean;
  updateLastEventAt: boolean;
  outcome: string;
};

// The shipper only emits second-precision ISO timestamps, so compare event
// times against database timestamps with up to 1s of truncation tolerance.
const SECOND_PRECISION_TOLERANCE_MS = 1000;

function beforeByMoreThan(
  eventAt: Date,
  reference: Date,
  toleranceMs = 0,
): boolean {
  return eventAt.getTime() < reference.getTime() - toleranceMs;
}

export function planIngestEventTransition(
  session: IngestEventSessionState,
  event: { type: IngestEventType; at: Date },
  options: { reconnectGraceMs: number },
): IngestEventPlan {
  const none = (outcome: string, updateLastEventAt = false): IngestEventPlan => ({
    transition: "none",
    enqueue: false,
    updateLastEventAt,
    outcome,
  });

  if (
    beforeByMoreThan(event.at, session.startedAt, SECOND_PRECISION_TOLERANCE_MS)
  ) {
    return none("ignored_stale_before_session");
  }
  if (session.lastEventAt && event.at.getTime() < session.lastEventAt.getTime()) {
    return none("ignored_stale_out_of_order");
  }

  if (event.type === "ready") {
    if (session.status === "ingesting") {
      return {
        transition: "mark_live",
        enqueue: true,
        updateLastEventAt: true,
        outcome: "marked_live",
      };
    }
    if (session.status === "ending") {
      if (!session.endingAt) {
        return none("ignored_missing_ending_at");
      }
      if (
        beforeByMoreThan(
          event.at,
          session.endingAt,
          SECOND_PRECISION_TOLERANCE_MS,
        )
      ) {
        return none("ignored_stale_before_ending");
      }
      if (event.at.getTime() - session.endingAt.getTime() > options.reconnectGraceMs) {
        return none("ignored_reconnect_expired");
      }
      return {
        transition: "mark_live",
        enqueue: false,
        updateLastEventAt: true,
        outcome: "resumed_live",
      };
    }
    if (ACTIVE_SESSION_STATUSES.includes(session.status)) {
      return none("ignored_already_active", true);
    }
    return none("ignored_not_active");
  }

  // not_ready / unpublish
  if (session.status === "live" || session.status === "degraded") {
    return {
      transition: "mark_ending",
      enqueue: false,
      updateLastEventAt: true,
      outcome: "marked_ending",
    };
  }
  if (session.status === "ending") {
    return none("ignored_already_ending", true);
  }
  if (session.status === "ingesting" || session.status === "transcoding") {
    return none("ignored_not_live", true);
  }
  return none("ignored_not_active");
}

export type ResolvedIngestEvent = {
  eventId: string;
  type: IngestEventType;
  at: Date;
  pathHash: string;
};

export type EventStoreSession = IngestEventSessionState & {
  id: string;
  channelId: string;
  streamId: string;
  attempt: number;
  ingestNode: string | null;
};

export type EventStoreApplyInput = {
  event: ResolvedIngestEvent;
  channelId: string | null;
  sessionId: string | null;
  now: Date;
  reconnectGraceMs: number;
};

export type EventStoreApplyResult =
  | { status: "duplicate" }
  | {
      status: "processed";
      outcome: string;
      updatedSession: boolean;
      enqueued: boolean;
    };

export interface IngestEventStore {
  findChannelIdByKeyHash(keyHash: string): Promise<string | null>;
  findActiveSessionByChannelId(channelId: string): Promise<EventStoreSession | null>;
  applyEvent(input: EventStoreApplyInput): Promise<EventStoreApplyResult>;
}

export type IngestEventResult =
  | { status: "duplicate" }
  | {
      status: "processed";
      outcome: string;
      updatedSession: boolean;
      enqueued: boolean;
    };

export type IngestEventService = {
  process(event: IngestEvent): Promise<IngestEventResult>;
};

export function createIngestEventService({
  store,
  mediaStore,
  config,
  now = () => new Date(),
}: {
  store: IngestEventStore;
  mediaStore: MediaStore;
  config: Pick<Config, "reconnectGraceMs">;
  now?: () => Date;
}): IngestEventService {
  return {
    async process(event) {
      const streamKey = parsePublishStreamKey(event.path);
      if (!streamKey) {
        // Route validation rejects malformed paths; keep the service safe if
        // invoked directly.
        return {
          status: "processed",
          outcome: "ignored_invalid_path",
          updatedSession: false,
          enqueued: false,
        };
      }

      const channelId = await store.findChannelIdByKeyHash(hashStreamKey(streamKey));
      let sessionId: string | null = null;
      if (channelId) {
        const session = await store.findActiveSessionByChannelId(channelId);
        if (session) {
          const boundPath = await mediaStore.getSessionMediaPath(session.id);
          // Validate path ownership against the session's Redis binding before
          // allowing the event to affect lifecycle state.
          if (boundPath === event.path) {
            sessionId = session.id;
          }
        }
      }

      const result = await store.applyEvent({
        event: {
          eventId: event.eventId,
          type: event.type,
          at: event.at,
          pathHash: hashEventPath(event.path),
        },
        channelId,
        sessionId,
        now: now(),
        reconnectGraceMs: config.reconnectGraceMs,
      });
      return result;
    },
  };
}
