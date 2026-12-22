import type { StreamSessionStatus } from "../db/schema";

export type PlaybackInfo =
  | { status: "offline" }
  | { status: "live"; url: string; expiresAt: null };

export function buildPlaybackUrl(publicHlsBaseUrl: string, sessionId: string): string {
  return `${publicHlsBaseUrl}/${sessionId}/master.m3u8`;
}

export function resolvePlayback(
  publicHlsBaseUrl: string,
  session: { id: string; status: StreamSessionStatus } | null,
): PlaybackInfo {
  if (!session || (session.status !== "live" && session.status !== "degraded")) {
    return { status: "offline" };
  }
  return {
    status: "live",
    url: buildPlaybackUrl(publicHlsBaseUrl, session.id),
    expiresAt: null,
  };
}
