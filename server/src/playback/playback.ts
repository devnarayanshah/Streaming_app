import type { StreamSessionStatus } from "../db/schema";

export type PlaybackInfo =
  | { status: "offline" }
  | { status: "live"; url: string; expiresAt: null };

export type PlaybackSource = "ingest" | "worker";

// Phase 1 uses MediaMTX's built-in HLS output (`index.m3u8`). Phase 2 uses the
// worker-generated ABR master (`master.m3u8`) once its output binding exists.
// The origin rewrites the public session path to the internal media path, so
// the stream key never appears in this URL.
export function buildPlaybackUrl(
  publicHlsBaseUrl: string,
  sessionId: string,
  source: PlaybackSource = "ingest",
): string {
  const playlist = source === "worker" ? "master.m3u8" : "index.m3u8";
  return `${publicHlsBaseUrl}/${sessionId}/${playlist}`;
}

export function resolvePlayback(
  publicHlsBaseUrl: string,
  session: { id: string; status: StreamSessionStatus } | null,
  options: { workerOutput?: boolean } = {},
): PlaybackInfo {
  if (!session || (session.status !== "live" && session.status !== "degraded")) {
    return { status: "offline" };
  }
  return {
    status: "live",
    url: buildPlaybackUrl(
      publicHlsBaseUrl,
      session.id,
      options.workerOutput ? "worker" : "ingest",
    ),
    expiresAt: null,
  };
}
