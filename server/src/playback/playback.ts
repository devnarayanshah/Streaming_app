import type { StreamSessionStatus } from "../db/schema";
import { createPlaybackToken, isPlaybackTokenLengthValid } from "./token";

export type PlaybackInfo =
  | { status: "offline" }
  | {
      status: "live";
      url: string;
      expiresAt: string | null;
      token?: string;
    };

export type PlaybackSource = "ingest" | "worker";

export type PlaybackSigningOptions = {
  secret: string;
  ttlMs: number;
  now?: Date;
};

export function isPlaybackReady(status: StreamSessionStatus): boolean {
  return status === "live" || status === "degraded";
}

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
  options: { workerOutput?: boolean; signing?: PlaybackSigningOptions } = {},
): PlaybackInfo {
  if (!session || !isPlaybackReady(session.status)) {
    return { status: "offline" };
  }
  const url = buildPlaybackUrl(
    publicHlsBaseUrl,
    session.id,
    options.workerOutput ? "worker" : "ingest",
  );
  if (!options.signing) {
    return { status: "live", url, expiresAt: null };
  }
  const { token, expiresAt } = createPlaybackToken({
    sessionId: session.id,
    secret: options.signing.secret,
    ttlMs: options.signing.ttlMs,
    now: options.signing.now,
  });
  if (!isPlaybackTokenLengthValid(token)) {
    throw new Error("playback token exceeded maximum length");
  }
  return { status: "live", url, expiresAt, token };
}
