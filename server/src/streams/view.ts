import type { RenditionInfo, StreamSessionStatus } from "../db/schema";
import type { streams, streamSessions } from "../db/schema";

export type PublicStreamStatus = "offline" | "live" | "degraded";

export function toPublicStreamStatus(
  sessionStatus: StreamSessionStatus | null | undefined,
): PublicStreamStatus {
  if (sessionStatus === "live") return "live";
  if (sessionStatus === "degraded") return "degraded";
  return "offline";
}

export type StreamView = {
  id: string;
  channelId: string;
  title: string;
  status: PublicStreamStatus;
  viewerCount: number | null;
  session: {
    id: string;
    status: StreamSessionStatus;
    attempt: number;
    startedAt: string;
    renditions: RenditionInfo[];
  } | null;
};

export function toStreamView(
  stream: typeof streams.$inferSelect,
  session: typeof streamSessions.$inferSelect | null,
  viewerCount: number | null = 0,
): StreamView {
  return {
    id: stream.id,
    channelId: stream.channelId,
    title: stream.title,
    status: toPublicStreamStatus(session?.status),
    viewerCount,
    session: session
      ? {
          id: session.id,
          status: session.status,
          attempt: session.attempt,
          startedAt: session.startedAt.toISOString(),
          renditions: session.renditions ?? [],
        }
      : null,
  };
}
