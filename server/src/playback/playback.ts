import type { StreamSessionStatus } from "../db/schema";

export type PlaybackInfo =
  | { status: "offline" }
  | { status: "live"; url: string; expiresAt: null };

// Phase 1 uses MediaMTX's built-in HLS output, whose master playlist is
// index.m3u8. The origin rewrites the public session path to the internal
// MediaMTX path, so the stream key never appears in this URL.
export function buildPlaybackUrl(publicHlsBaseUrl: string, sessionId: string): string {
  return `${publicHlsBaseUrl}/${sessionId}/index.m3u8`;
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
